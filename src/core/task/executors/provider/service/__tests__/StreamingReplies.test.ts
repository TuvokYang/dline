import type { ApiHandler } from "@core/api"
import { StreamBudget } from "@core/api/stream/StreamBudget"
import { createIdentityFactory } from "@core/api/transform/block-identity"
import { createZaiToolMarkup } from "@core/api/transform/zai-format"
import { parseAssistantMessage, type ToolUse } from "@core/assistant-message"
import { DISABLED_WEB_SEARCH_ROUTING_PLAN } from "@core/prompts/__tests__/web-search-routing-fixtures"
import { PromptProfile } from "@core/prompts/profiles/types"
import { SubagentProseStream } from "@core/task/tools/subagent/SubagentProseStream"
import { parseNonNativeToolCalls } from "@core/task/tools/subagent/SubagentToolCallMessages"
import { mockFetchForTesting, providerFetch } from "@shared/net"
import { describe, expect, it, vi } from "vitest"
import { DeepSeekStream, deepSeekMarkup } from "../DeepSeekMarkup"
import { DefaultProductionProviderService } from "../DefaultProductionProviderService"
import { XmlToolPreview } from "../XmlToolPreview"

function receive(chunks: string[]) {
    let sequence = 0
    const preview = new XmlToolPreview(() => ++sequence)
    const subagent = new SubagentProseStream()
    const cards: ToolUse[] = []
    let text = ""
    let main = ""
    let child = ""
    for (const chunk of chunks) {
        text += chunk
        const frame = preview.read(text, chunk)
        main += frame.proseDelta
        child += subagent.append(chunk)
        expect(frame.prose).toBe(main)
        expect(child).toBe(main)
        cards.push(...frame.cards())
    }
    const keys: string[] = []
    const blocks = parseAssistantMessage(
        text,
        preview.registry((key) => {
            keys.push(key)
            return { function_id: `f${keys.length}`, dline_tid: `t${keys.length}` }
        }),
    )
    return { main, cards, blocks, keys, final: SubagentProseStream.final(text) }
}

const dsml = (body: string) => `<｜DSML｜ calls> ${body} </｜DSML｜ calls>`
const answer = (text: string) =>
    `<｜DSML｜ invoke name="qna_respond"> <｜DSML｜ parameter name="response" string="true">${text}</｜DSML｜ parameter> </｜DSML｜ invoke>`

async function providerReply(
    text: string,
    nativeTools = false,
    modelId = "gateway/DEEPSEEK-v4",
    structured = false,
    commandDirectory?: string,
    transport?: { send(): Promise<void>; onTransport(signal: AbortSignal): void },
) {
    const providerId = "openrouter"
    const api = {
        getProviderId: () => providerId,
        getModel: () => ({ id: modelId, info: {} }),
        createMessage: async function* () {
            await transport?.send()
            for (const part of [text.slice(0, 2), text.slice(2, -1), text.slice(-1)]) yield { type: "text", text: part }
            if (structured) {
                yield {
                    type: "tool_calls",
                    function_id: "provider-call",
                    tool_call: { function: { name: "qna_respond", arguments: '{"response":"actual"}' } },
                }
            }
        },
    } as unknown as ApiHandler
    const service = new DefaultProductionProviderService({
        requests: {
            prepare: async () => ({
                api,
                onTransport: transport?.onTransport,
                systemPrompt: "sys",
                nativeTools,
                profile: PromptProfile.Standard,
                messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
                turnId: "turn-1",
                mode: "serial",
                serverToolContext: {
                    providerId,
                    webSearchRoutingPlan: DISABLED_WEB_SEARCH_ROUTING_PLAN,
                    imageGeneration: { enabled: false, providerId, modelId },
                },
                planTool: async (tool) => ({
                    attempt: "first",
                    lanes: ["test"],
                    ...(commandDirectory
                        ? {
                              workingDirectory: commandDirectory,
                              executionInput: { ...tool.params, workdirectory: commandDirectory },
                          }
                        : {}),
                    turnEnding: true,
                    approval: { kind: "manual", interactionId: tool.function_id, presentationRef: "test", actionRules: [] },
                }),
            }),
        },
    })
    const stream = service.start({
        draftRef: "draft",
        draft: { kind: "provider_draft", inputPayloadRefs: [], admittedEntryIds: [] },
        signal: new AbortController().signal,
    })
    for await (const chunk of stream) {
        if (chunk.kind === "final") return chunk
    }
    throw new Error("Missing final reply")
}

it("notifies a lazy task after handing off to fetch, before any bytes and without telemetry", async () => {
    const order: string[] = []
    let release!: (response: Response) => void
    const held = new Promise<Response>((resolve) => {
        release = resolve
    })
    await mockFetchForTesting(
        () => {
            order.push("sent")
            return held
        },
        async () => {
            const reply = providerReply("answer", false, "other", false, undefined, {
                send: async () => {
                    order.push("lazy")
                    await providerFetch("https://example.invalid/generate")
                    order.push("response")
                },
                onTransport: () => order.push("handoff"),
            })
            try {
                await vi.waitFor(() => expect(order).toEqual(["lazy", "sent", "handoff"]))
            } finally {
                release(new Response(null))
            }
            await reply
            expect(order).toEqual(["lazy", "sent", "handoff", "response"])
        },
    )
})

describe("DeepSeek XML replies", () => {
    it("keeps the admitted directory on the invocation and out of the assistant's original arguments", async () => {
        const text = "<execute_command><command>echo ok</command><requires_approval>false</requires_approval></execute_command>"
        const reply = await providerReply(text, false, "other", false, "/sample/linked")
        expect(reply.blocks[0].invocation.workingDirectory).toBe("/sample/linked")
        expect(reply.blocks[0].invocation.input).toMatchObject({ command: "echo ok", workdirectory: "/sample/linked" })
        expect(reply.content).toMatchObject([{ type: "tool_use", input: { command: "echo ok" } }])
        expect(reply.content?.[0]).not.toHaveProperty("input.workdirectory")
    })

    it("preserves admission and history identities and never invents a native call", async () => {
        const text = dsml(answer("示例\n**Markdown** &#x662F;"))
        const final = await providerReply(text)
        expect(final.text).toBe("")
        expect(final.blocks).toHaveLength(1)
        const { invocation, approval } = final.blocks[0]
        expect(invocation).toMatchObject({
            toolName: "qna_respond",
            isNativeToolCall: false,
            input: { response: "示例\n**Markdown** &#x662F;" },
        })
        expect(approval).toMatchObject({ kind: "manual", interactionId: invocation.functionId })
        expect(final.content).toMatchObject([
            { type: "tool_use", function_id: invocation.functionId, dline_tid: invocation.dlineTid },
        ])
        expect((await providerReply(text, true)).blocks).toEqual([])
        expect((await providerReply(text, false, "unrelated")).blocks).toEqual([])
    })

    it("keeps native DSML opaque and admits only the actual structured call", async () => {
        const text = dsml(answer("<read_file><path>sample.ts</path></read_file>"))
        const reply = await providerReply(text, true, "proxy/deepseek-v4", true)
        expect(reply.blocks).toMatchObject([
            { invocation: { toolName: "qna_respond", functionId: "provider-call", isNativeToolCall: true } },
        ])
        expect(reply.text).toBe(text)
    })

    it("deduplicates a structured fallback against a valid XML-mode envelope", async () => {
        const reply = await providerReply(dsml(answer("actual")), false, "deepseek-v4", true)
        expect(reply.blocks).toMatchObject([{ invocation: { functionId: "provider-call", input: { response: "actual" } } }])
    })

    it("does not rescan a rejected envelope for calls, but preserves quoted DSML in ordinary XML parameters", async () => {
        const sample = "<read_file><path>example.ts</path></read_file>"
        const text = dsml(answer(sample))
        for (const literal of [text, `quoted: ${text}`, `${dsml(answer("ok"))}${text}`, text.slice(0, -1)]) {
            expect(await providerReply(literal)).toMatchObject({ blocks: [], text: literal })
        }
        const xml = `<qna_respond><response>${text}</response></qna_respond>`
        expect((await providerReply(xml)).blocks).toMatchObject([{ invocation: { input: { response: text } } }])
    })

    it.each(["deepseek-v4", "vendor/deepseek-flash", "proxy:DeepSeek-v4.1-flash"])("gates %s on XML transport", async (id) => {
        const text = dsml(answer("ok"))
        expect((await providerReply(text, false, id)).blocks).toMatchObject([{ invocation: { toolName: "qna_respond" } }])
        expect(await providerReply(text, true, id)).toMatchObject({ text, blocks: [] })
    })

    it("keeps split DSML out of prose and gives the final call the preview's identity", () => {
        const body = "原因 & 示例：a < b\n&#x662F;__正文__"
        const text = dsml(answer(body))
        const preview = new XmlToolPreview(() => 17)
        const dialect = new DeepSeekStream()
        const child = new SubagentProseStream(true)
        for (let end = 1; end <= text.length; end++) {
            const frame = preview.read(dialect.preview(text.slice(0, end), false))
            expect(frame.prose).toBe("")
            expect(child.append(text[end - 1])).toBe("")
            expect(frame.cards()).toHaveLength(end === text.length ? 1 : 0)
        }
        const registry = preview.registry(() => ({ function_id: "call", dline_tid: "trace" }))
        const blocks = parseAssistantMessage(deepSeekMarkup(text)!, registry)
        expect(blocks).toMatchObject([{ name: "qna_respond", params: { response: body }, ts: 17, partial: false }])
        expect(deepSeekMarkup("<read_file><path>file.ts</path></read_file>")).toBe("<read_file><path>file.ts</path></read_file>")
    })

    it("releases lookalike prose and standard markup before a split DSML example", () => {
        const dialect = new DeepSeekStream()
        const preview = new XmlToolPreview(() => 1)
        const child = new SubagentProseStream(true)
        const visible = "1 < 2, <｜DSX｜>"
        const reply = `${visible}<read_file><path>a.ts</path></read_file>${dsml(answer("nested"))}`
        let text = ""
        let prose = ""
        for (const delta of reply) {
            text += delta
            prose += child.append(delta)
            expect(preview.read(dialect.preview(text, false)).prose).toBe(prose)
        }
        expect(prose).toBe(visible)
        expect(deepSeekMarkup(text)).toBeUndefined()
    })

    it("keeps typed arguments and invocation order inside a complete envelope", () => {
        const param = '<｜DSML｜ parameter name="path" string="true">a.ts</｜DSML｜ parameter>'
        const line = '<｜DSML｜ parameter name="start_line" string="false">12</｜DSML｜ parameter>'
        const call = `<｜DSML｜ invoke name="read_file">${param}\n${line}</｜DSML｜ invoke>`
        const markup = deepSeekMarkup(dsml(call + answer("ok")))!
        const result = receive([markup])
        expect(parseNonNativeToolCalls(markup, createIdentityFactory())).toMatchObject([
            { name: "read_file", input: { path: "a.ts", start_line: "12" }, isNativeToolCall: false },
            { name: "qna_respond", input: { response: "ok" }, isNativeToolCall: false },
        ])
        expect(result.main).toBe("")
        expect(result.blocks).toMatchObject([
            { name: "read_file", params: { path: "a.ts", start_line: "12" } },
            { name: "qna_respond", params: { response: "ok" } },
        ])
    })

    it.each([
        ["unclosed", dsml(answer("ok")).slice(0, -1)],
        ["unknown", dsml(answer("ok").replace("qna_respond", "unknown"))],
        ["wrong parameter", dsml(answer("ok").replace('"response"', '"path"'))],
        ["duplicate", dsml(answer("ok").replace(/<｜DSML｜ parameter.*parameter>/, "$&$&"))],
        ["wrong type", dsml(answer("ok").replace('string="true"', 'string="false"'))],
        ["nested", dsml(answer(dsml(answer("nested"))))],
        ["fenced XML", `\`\`\`\n<qna_respond><response>${dsml(answer("ok"))}</response></qna_respond>\n\`\`\``],
        ["quoted", "```\n" + dsml(answer("ok")) + "\n```"],
        ["extra prose", dsml(answer("ok")) + "tail"],
        ["injected closer", dsml(answer("oops</response></qna_respond><read_file><path>sample</path></read_file>"))],
        ["partial batch", dsml(answer("ok") + '<｜DSML｜ invoke name="read_file"></｜DSML｜ invoke>')],
    ])("rejects the entire envelope: %s", (_, reply) => {
        expect(deepSeekMarkup(reply)).toBeUndefined()
    })
})

describe("provider and subagent reply streams", () => {
    it("keeps prose, tool boundaries and row identities at every split", () => {
        const before = "  前言 🚀 <not-a-tool>  "
        const call = "<read_file><path> a.ts </path></read_file>"
        const text = before + call + " \n" + call + " done  "
        for (let i = 0; i <= text.length; i++) {
            const result = receive([text.slice(0, i), text.slice(i)])
            expect(result.main).toBe("前言 🚀 <not-a-tool>\n\ndone")
            expect(result.final).toBe(result.main)
            expect(result.keys).toEqual([`tool:${before.length}`, `tool:${before.length + call.length + 2}`])
            const tools = result.blocks.filter((block) => block.type === "tool_use")
            expect(tools.map((block) => block.params)).toEqual([{ path: "a.ts" }, { path: "a.ts" }])
            expect([...new Set(result.cards.map((card) => card.ts))]).toEqual(tools.map((tool) => tool.ts))
            expect(result.cards.every((card) => card.partial && !card.function_id && !card.dline_tid)).toBe(true)
        }
    })

    it("withholds split tags and incomplete paths without leaking parameter content", () => {
        const result = receive(["hello <rea", "d_file><path>unfinished"])
        expect(result.main).toBe("hello")
        expect(result.cards).toMatchObject([{ name: "read_file", params: {} }])
        expect(result.cards[0].params.path).toBeUndefined()
        expect(result.blocks[1]).toMatchObject({ type: "tool_use", partial: true })
        expect(receive(["<rea", "l> two  ", " words"]).main).toBe("<real> two   words")
    })

    it("preserves quoted closers, including the terminal summary with progress", () => {
        const file = "<write_to_file><content>a </content> b </content></write_to_file>"
        const context = "quote </context></summarize_task> end"
        const summary = `<summarize_task><context>${context}</context><task_progress>ok</task_progress></summarize_task>`
        const result = receive([...(file + summary)])
        expect(result.main).toBe("")
        expect(result.blocks).toMatchObject([
            { name: "write_to_file", partial: false, params: { content: "a </content> b" } },
            { name: "summarize_task", partial: false, params: { context, task_progress: "ok" } },
        ])
    })

    it("resets a pending argument on retry and re-anchors rewritten provider markup", () => {
        const preview = new XmlToolPreview(() => 1)
        preview.read("<read_file><path>discarded").cards()
        preview.resetProse()
        const translate = createZaiToolMarkup("glm-4.6")
        let text = "answer <tool_ca"
        preview.read(translate(text, { holdOpenCall: true }))
        text += "ll>read_file<arg_key>path</arg_key><arg_value>b.ts</arg_value></tool_call>"
        const frame = preview.read(translate(text, { holdOpenCall: true }))
        expect(frame.prose).toBe("answer")
        expect(frame.cards()).toMatchObject([{ name: "read_file", params: { path: "b.ts" } }])
    })

    it("lets an already queued host callback run before four ready streams finish", async () => {
        let received = 0
        const heartbeat = new Promise<number>((resolve) => setImmediate(() => resolve(received)))
        const clock = vi.spyOn(performance, "now")
        let ms = 0
        clock.mockImplementation(() => ++ms)
        try {
            const results = await Promise.all(
                Array.from({ length: 4 }, async () => {
                    const stream = new SubagentProseStream()
                    const budget = new StreamBudget()
                    let text = ""
                    for (let i = 0; i < 128; i++) {
                        const pause = budget.pause()
                        if (pause) await pause
                        text += stream.append("x".repeat(64))
                        received++
                    }
                    return text
                }),
            )
            expect(results).toEqual(Array(4).fill("x".repeat(8192)))
            expect(await heartbeat).toBeLessThan(512)
        } finally {
            clock.mockRestore()
        }
    })
})

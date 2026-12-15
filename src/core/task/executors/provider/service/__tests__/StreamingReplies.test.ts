import { StreamBudget } from "@core/api/stream/StreamBudget"
import { createZaiToolMarkup } from "@core/api/transform/zai-format"
import { parseAssistantMessage, type ToolUse } from "@core/assistant-message"
import { SubagentProseStream } from "@core/task/tools/subagent/SubagentProseStream"
import { describe, expect, it, vi } from "vitest"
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

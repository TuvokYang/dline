import { describe, expect, it, vi } from "vitest"
import { parseDurableToolResult, replayDurableToolResult } from "../../DurableToolResult"
import { toolPool } from "../../kernel"
import type { TaskPayloadStore } from "../../stores"
import { InMemoryConversationJournal } from "../../stores"
import { decodeTaskPayload, encodeTaskPayload } from "../../stores/payload/TaskPayloadCodec"
import type { DialogDraftEnvelope, ToolInvocationEnvelope, ToolResultEnvelope } from "../../stores/payload/TaskPayloadEnvelopes"
import { createProductionToolAdapter } from "./ProductionToolAdapter"
import { InMemoryToolApprovalFeedbackLedger } from "./ToolApprovalFeedbackLedger"
import { createDeniedSurface } from "./ToolDomainSurface"
import { TurnToolScheduler } from "./TurnToolScheduler"

const INVOCATION: ToolInvocationEnvelope = {
    kind: "tool_invocation",
    toolName: "read_file",
    input: { path: "a.ts" },
    functionId: "function-1",
    dlineTid: "block-1",
    presentationId: 1,
    isNativeToolCall: false,
}

class MemoryPayloads implements TaskPayloadStore {
    private sequence = 0
    private readonly values = new Map<string, Uint8Array>()
    async put(payload: Uint8Array): Promise<string> {
        const ref = `payload:${++this.sequence}`
        this.values.set(ref, payload)
        return ref
    }
    async read(ref: string): Promise<Uint8Array> {
        const value = this.values.get(ref)
        if (!value) throw new Error(`MissingPayload:${ref}`)
        return value
    }
}

describe("createProductionToolAdapter", () => {
    it("admits 128 independent calls by default and queues the next until a permit is released", async () => {
        const scheduler = new TurnToolScheduler({ readConfiguredLimit: () => undefined })
        let release!: () => void
        const held = new Promise<void>((resolve) => (release = resolve))
        const started: number[] = []
        const jobs = Array.from({ length: 129 }, (_, index) =>
            scheduler.schedule({
                turnId: "turn",
                mode: "parallel",
                block: {
                    blockId: `block-${index}`,
                    attempt: "1",
                    index,
                    lanes: [],
                    turnEnding: false,
                    invocationRef: `${index}`,
                },
                run: async () => {
                    started.push(index)
                    await held
                },
            }),
        )
        try {
            await vi.waitFor(() => expect(started).toHaveLength(128))
            expect(started).not.toContain(128)
        } finally {
            release()
            await Promise.all(jobs)
        }
        expect(started.at(-1)).toBe(128)
    })

    it.each(["parallel", "serial"] as const)("separates command capacity only in parallel turns (mode: %s)", async (mode) => {
        const scheduler = new TurnToolScheduler({ readConfiguredLimit: () => 1 })
        const started: number[] = []
        let release!: () => void
        const held = new Promise<void>((resolve) => (release = resolve))
        const tools = [
            "read_file",
            "search_files",
            ...Array<string>(33).fill("execute_command"),
            "kill_command",
            "attempt_completion",
        ]
        const jobs = tools.map((name, index) =>
            scheduler.schedule({
                turnId: "mixed",
                mode,
                block: {
                    blockId: `block-${index}`,
                    attempt: "1",
                    index,
                    pool: toolPool(name),
                    lanes: [],
                    turnEnding: name === "attempt_completion",
                    invocationRef: `${index}`,
                },
                run: async () => {
                    started.push(index)
                    await held
                    if (index === 2) throw new Error("Command failed")
                },
            }),
        )
        try {
            const expected = mode === "serial" ? [0] : [0, ...Array.from({ length: 32 }, (_, i) => i + 2), 35]
            await vi.waitFor(() => expect(started).toEqual(expected))
        } finally {
            release()
            await Promise.all(jobs)
        }
        expect((await jobs[2]).error).toBeInstanceOf(Error)
        expect(started).toHaveLength(tools.length)
        expect(started.at(-1)).toBe(tools.length - 1)
    })

    it("runs independent tools together without crossing a shared lane or the ending barrier", async () => {
        const scheduler = new TurnToolScheduler({ readConfiguredLimit: () => 3 })
        const started: number[] = []
        let release!: () => void
        const first = new Promise<void>((resolve) => {
            release = resolve
        })
        const schedule = (index: number, lanes: string[], turnEnding = false) =>
            scheduler.schedule({
                turnId: "turn",
                mode: "parallel",
                block: { blockId: `block-${index}`, attempt: "1", index, lanes, turnEnding, invocationRef: `ref-${index}` },
                run: async () => {
                    started.push(index)
                    if (index === 0) await first
                },
            })
        const a = schedule(0, ["a"])
        const same = schedule(1, ["a"])
        const other = schedule(2, ["b"])
        const end = schedule(3, [], true)
        await other
        expect(started).toEqual([0, 2])
        release()
        await Promise.all([a, same, end])
        expect(started).toEqual([0, 2, 1, 3])
    })

    it("decodes invocations, persists results, and releases owned resources", async () => {
        const payloads = new MemoryPayloads()
        const journal = new InMemoryConversationJournal()
        const invocation: ToolInvocationEnvelope = {
            kind: "tool_invocation",
            toolName: "read_file",
            input: { path: "a.ts" },
            functionId: "function-1",
            dlineTid: "block-1",
            presentationId: 1,
            isNativeToolCall: false,
        }
        const invocationRef = await payloads.put(encodeTaskPayload(invocation))
        const revertDiff = vi.fn(async () => undefined)
        const cancelCommand = vi.fn(async () => undefined)
        const options = createProductionToolAdapter({
            payloads,
            journal,
            resources: { revertDiff, cancelCommand },
            surface: createDeniedSurface("detached_domain"),
            service: { execute: async () => ({ content: "file contents" }) },
            scheduler: new TurnToolScheduler({ readConfiguredLimit: () => undefined }),
        })
        await options.runner.runBlock({ commandId: "command-1", turnId: "turn-1", dlineTid: "block-1", invocationRef })
        const entry = await journal.findByOperation("tool.result:command-1")
        if (!entry?.payloadRef) throw new Error("missing result")
        expect(decodeTaskPayload<ToolResultEnvelope>(await payloads.read(entry.payloadRef))).toEqual({
            kind: "tool_result",
            blockId: "block-1",
            content: "file contents",
        })
        const order = { haltId: "halt-1", reason: "cancel" } as const
        await options.runner.requestStop?.(order)
        await options.runner.release(order)
        expect(revertDiff).toHaveBeenCalledOnce()
        expect(cancelCommand).toHaveBeenCalledOnce()
    })

    describe("a result whose effect follows it", () => {
        const directive = {
            type: "start_successor_task",
            task: "Finish the migration",
            context: "Carry it forward",
            functionId: "function-1",
            dlineTid: "block-1",
        } as const

        async function run(outcome: "handed_off" | "refused") {
            const payloads = new MemoryPayloads()
            const journal = new InMemoryConversationJournal()
            const invocationRef = await payloads.put(encodeTaskPayload(INVOCATION))
            const recordedBeforeStart: boolean[] = []
            const publishPostCommit = vi.fn(async (request: { readonly beforeStart?: () => Promise<void> }) => {
                if (outcome === "refused") return outcome
                recordedBeforeStart.push(Boolean(await journal.findByOperation("tool.result:command-handoff")))
                await request.beforeStart?.()
                return outcome
            })
            const options = createProductionToolAdapter({
                payloads,
                journal,
                resources: { revertDiff: async () => undefined, cancelCommand: async () => undefined },
                surface: createDeniedSurface("detached_domain"),
                service: { execute: async () => ({ content: "created", postCommit: directive }) },
                scheduler: new TurnToolScheduler({ readConfiguredLimit: () => undefined }),
                publishPostCommit,
            })
            await options.runner.runBlock({ commandId: "command-handoff", turnId: "turn-1", dlineTid: "block-1", invocationRef })
            const entry = await journal.findByOperation("tool.result:command-handoff")
            if (!entry?.payloadRef) throw new Error("missing result")
            return {
                publishPostCommit,
                recordedBeforeStart,
                result: decodeTaskPayload<ToolResultEnvelope>(await payloads.read(entry.payloadRef)),
            }
        }

        it("records the result only once the directive is accepted", async () => {
            const { publishPostCommit, recordedBeforeStart, result } = await run("handed_off")

            expect(publishPostCommit).toHaveBeenCalledWith(expect.objectContaining({ directive }))
            expect(recordedBeforeStart).toEqual([false])
            expect(result).toEqual({ kind: "tool_result", blockId: "block-1", content: "created" })
        })

        // Stopping the task first refuses the handoff; the call must not claim it happened.
        it("records a refused directive as the call's failure instead of its result", async () => {
            const { result } = await run("refused")

            expect(result.failed).toBe(true)
            expect(result.content).not.toContain("created")
        })
    })

    // The handler returns attached PDFs with its result; storing each as its own
    // payload is what lets the next request place them after the result.
    it("completes an already-persisted model-facing failed result without writing a duplicate", async () => {
        const payloads = new MemoryPayloads()
        const journal = new InMemoryConversationJournal()
        const invocationRef = await payloads.put(encodeTaskPayload(INVOCATION))
        const options = createProductionToolAdapter({
            payloads,
            journal,
            resources: { revertDiff: async () => undefined, cancelCommand: async () => undefined },
            surface: createDeniedSurface("detached_domain"),
            service: { execute: async () => ({ content: "missing server", failed: true }) },
            scheduler: new TurnToolScheduler({ readConfiguredLimit: () => undefined }),
        })

        await expect(
            options.runner.runBlock({ commandId: "command-failed", turnId: "turn-1", dlineTid: "block-1", invocationRef }),
        ).resolves.toEqual({ failed: true })

        const entry = await journal.findByOperation("tool.result:command-failed")
        if (!entry?.payloadRef) throw new Error("missing failed result")
        expect(decodeTaskPayload<ToolResultEnvelope>(await payloads.read(entry.payloadRef))).toEqual({
            kind: "tool_result",
            blockId: "block-1",
            content: "missing server",
            failed: true,
        })
    })

    it("stores the documents a result carries and references them from the result", async () => {
        const payloads = new MemoryPayloads()
        const journal = new InMemoryConversationJournal()
        const document = {
            type: "attached_document" as const,
            path: "/work/spec.pdf",
            media_type: "application/pdf" as const,
            data: "JVBERi0xLjQKJSVFT0YK",
            byte_length: 16,
            fallback_text: "Hello PDF",
        }
        const options = createProductionToolAdapter({
            payloads,
            journal,
            resources: { revertDiff: async () => undefined, cancelCommand: async () => undefined },
            surface: createDeniedSurface("detached_domain"),
            service: { execute: async () => ({ content: "answered", documents: [document] }) },
            scheduler: new TurnToolScheduler({ readConfiguredLimit: () => undefined }),
        })

        await options.runner.runBlock({
            commandId: "command-1",
            turnId: "turn-1",
            dlineTid: "block-1",
            invocationRef: await payloads.put(encodeTaskPayload(INVOCATION)),
        })

        const entry = await journal.findByOperation("tool.result:command-1")
        if (!entry?.payloadRef) throw new Error("missing result")
        const result = decodeTaskPayload<ToolResultEnvelope>(await payloads.read(entry.payloadRef))
        expect(result).toMatchObject({ kind: "tool_result", blockId: "block-1", content: "answered" })
        expect(result.documentPayloadRefs).toHaveLength(1)
        expect(decodeTaskPayload(await payloads.read(result.documentPayloadRefs?.[0] ?? ""))).toEqual({
            kind: "attached_document",
            document,
        })
    })

    it("journals the approval feedback its block carries, after the result", async () => {
        // An approval is planned from the turn, so a note typed while approving is
        // not an intake entry; journaling it here is its only route to the provider.
        const payloads = new MemoryPayloads()
        const journal = new InMemoryConversationJournal()
        const approvalFeedback = new InMemoryToolApprovalFeedbackLedger()
        approvalFeedback.record("block-1", { text: "only the header", images: [], files: ["notes.md"] })
        const options = createProductionToolAdapter({
            payloads,
            journal,
            approvalFeedback,
            resources: { revertDiff: async () => undefined, cancelCommand: async () => undefined },
            surface: createDeniedSurface("detached_domain"),
            service: { execute: async () => ({ content: "file contents" }) },
            scheduler: new TurnToolScheduler({ readConfiguredLimit: () => undefined }),
        })

        await options.runner.runBlock({
            commandId: "command-1",
            turnId: "turn-1",
            dlineTid: "block-1",
            invocationRef: await payloads.put(encodeTaskPayload(INVOCATION)),
        })

        const feedback = await journal.findByOperation("tool.approval_feedback:command-1")
        if (!feedback?.payloadRef) throw new Error("missing approval feedback")
        expect(decodeTaskPayload<DialogDraftEnvelope>(await payloads.read(feedback.payloadRef))).toEqual({
            kind: "dialog_draft",
            text: "only the header",
            images: [],
            files: ["notes.md"],
        })
        const result = await journal.findByOperation("tool.result:command-1")
        expect(result?.watermark.seq).toBeLessThan(feedback.watermark.seq)
        // Consumed by this block, so a later block cannot inherit the instruction.
        expect(approvalFeedback.take("block-1")).toBeUndefined()
    })

    it("consumes the approval feedback even when the tool fails", async () => {
        const payloads = new MemoryPayloads()
        const journal = new InMemoryConversationJournal()
        const approvalFeedback = new InMemoryToolApprovalFeedbackLedger()
        approvalFeedback.record("block-1", { text: "careful here" })
        const options = createProductionToolAdapter({
            payloads,
            journal,
            approvalFeedback,
            resources: { revertDiff: async () => undefined, cancelCommand: async () => undefined },
            surface: createDeniedSurface("detached_domain"),
            service: {
                execute: async () => {
                    throw new Error("tool exploded")
                },
            },
            scheduler: new TurnToolScheduler({ readConfiguredLimit: () => undefined }),
        })

        await expect(
            options.runner.runBlock({
                commandId: "command-1",
                turnId: "turn-1",
                dlineTid: "block-1",
                invocationRef: await payloads.put(encodeTaskPayload(INVOCATION)),
            }),
        ).rejects.toThrow()

        expect(await journal.findByOperation("tool.approval_feedback:command-1")).toBeDefined()
        expect(approvalFeedback.take("block-1")).toBeUndefined()
    })

    it("persists a failure as a canonical tool result", async () => {
        // The conversation still owes this block a result. Writing the raw message
        // produced a journal entry the next provider request could not materialize,
        // which failed every later turn of the task.
        const payloads = new MemoryPayloads()
        const journal = new InMemoryConversationJournal()
        const options = createProductionToolAdapter({
            payloads,
            journal,
            resources: { revertDiff: async () => undefined, cancelCommand: async () => undefined },
            surface: createDeniedSurface("detached_domain"),
            service: {
                execute: async () => {
                    throw new Error("phase_invalid")
                },
            },
            scheduler: new TurnToolScheduler({ readConfiguredLimit: () => undefined }),
        })

        await expect(
            options.runner.runBlock({
                commandId: "command-1",
                turnId: "turn-1",
                dlineTid: "block-1",
                invocationRef: await payloads.put(encodeTaskPayload(INVOCATION)),
            }),
        ).rejects.toThrow("phase_invalid")

        const entry = await journal.findByOperation("tool.result:command-1")
        if (!entry?.payloadRef) throw new Error("missing result")
        const envelope = decodeTaskPayload<ToolResultEnvelope>(await payloads.read(entry.payloadRef))
        expect(envelope.failed).toBe(true)
        expect(parseDurableToolResult(envelope.content)).toMatchObject({
            type: "tool_result",
            function_id: "function-1",
            dline_tid: "block-1",
            is_error: true,
            content: [{ type: "text", text: "phase_invalid" }],
        })
    })

    it("persists the failure of a call that was never recorded as a result the next request reads as prose", async () => {
        const payloads = new MemoryPayloads()
        const journal = new InMemoryConversationJournal()
        const options = createProductionToolAdapter({
            payloads,
            journal,
            resources: { revertDiff: async () => undefined, cancelCommand: async () => undefined },
            surface: createDeniedSurface("detached_domain"),
            service: {
                execute: async () => {
                    throw new Error("phase_invalid")
                },
            },
            scheduler: new TurnToolScheduler({ readConfiguredLimit: () => undefined }),
        })

        await expect(
            options.runner.runBlock({
                commandId: "command-1",
                turnId: "turn-1",
                dlineTid: "block-1",
                invocationRef: await payloads.put(encodeTaskPayload({ ...INVOCATION, resultReplay: "text" })),
            }),
        ).rejects.toThrow("phase_invalid")

        const entry = await journal.findByOperation("tool.result:command-1")
        if (!entry?.payloadRef) throw new Error("missing result")
        const envelope = decodeTaskPayload<ToolResultEnvelope>(await payloads.read(entry.payloadRef))
        expect(replayDurableToolResult(envelope.content)).toEqual([{ type: "text", text: "[read_file] Result:\nphase_invalid" }])
    })

    it("writes no feedback entry when the user approved without typing", async () => {
        const payloads = new MemoryPayloads()
        const journal = new InMemoryConversationJournal()
        const options = createProductionToolAdapter({
            payloads,
            journal,
            approvalFeedback: new InMemoryToolApprovalFeedbackLedger(),
            resources: { revertDiff: async () => undefined, cancelCommand: async () => undefined },
            surface: createDeniedSurface("detached_domain"),
            service: { execute: async () => ({ content: "file contents" }) },
            scheduler: new TurnToolScheduler({ readConfiguredLimit: () => undefined }),
        })

        await options.runner.runBlock({
            commandId: "command-1",
            turnId: "turn-1",
            dlineTid: "block-1",
            invocationRef: await payloads.put(encodeTaskPayload(INVOCATION)),
        })

        expect(await journal.findByOperation("tool.approval_feedback:command-1")).toBeUndefined()
    })
})

import { strict as assert } from "node:assert"
import * as skills from "@core/context/instructions/user-instructions/skills"
import { formatResponse } from "@core/prompts/responses"
import type { ClineAssistantContent } from "@shared/messages"
import { describe, expect, it, vi } from "vitest"
import { DlineDefaultTool } from "@/shared/tools"

vi.mock("@/config", () => import("./SubagentRunner.config.fixture"))

import { appendLoopStopRecovery, describeLoopStop, loopStopBackoffMs } from "../SubagentLoopRecovery"
import { SubagentRunner } from "../SubagentRunner"
import {
    createTaskConfig,
    initializeHostProvider,
    stubApiHandler,
    stubSystemPrompt,
    useSubagentRunnerTestLifecycle,
} from "./SubagentRunner.fixtures"

/** A unit no prompt, budget note or workspace block can contain by accident. */
const LOOP_UNIT = "zz-loop-marker "
/** Enough verbatim copies to clear the detector's repeated-character gate. */
const LOOP_TEXT = LOOP_UNIT.repeat(80)

function prepareSuite() {
    stubSystemPrompt(false)
    vi.spyOn(skills, "discoverSkills").mockResolvedValue([])
    vi.spyOn(skills, "getAvailableSkills").mockReturnValue([])
    initializeHostProvider()
}

/** Every text block one request sent, in order. */
function requestText(createMessage: ReturnType<typeof vi.fn>, call: number): string {
    const messages = createMessage.mock.calls[call]?.[1] as Array<{ content: Array<{ text?: string }> }>
    return messages
        .flatMap((message) => message.content)
        .map((block) => block.text ?? "")
        .join("\n")
}

/**
 * One complete native attempt that ends the run.
 *
 * The arguments arrive in two deltas, the way a provider streams them, so the
 * handler only finalizes the call once the whole payload is present.
 */
function completionChunks(result: string) {
    const payload = `{"result":"${result}"}`
    return [
        { type: "usage" as const, inputTokens: 10, outputTokens: 5 },
        {
            type: "tool_calls" as const,
            function_id: "fn-complete",
            tool_index: 0,
            tool_call: { function: { name: DlineDefaultTool.ATTEMPT, arguments: payload.slice(0, 6) } },
        },
        {
            type: "tool_calls" as const,
            function_id: "fn-complete",
            tool_index: 0,
            tool_call: { function: { name: DlineDefaultTool.ATTEMPT, arguments: payload.slice(6) } },
        },
    ]
}

function textOf(message: { content: unknown }): string {
    return (message.content as Array<{ text?: string }>).map((block) => block.text ?? "").join("\n")
}

describe("SubagentLoopRecovery", () => {
    it("resumes at once, then backs off with a bounded pause", () => {
        expect([1, 2, 3, 9].map((stops) => loopStopBackoffMs(stops))).toEqual([0, 250, 1_000, 1_000])
    })

    it("names the channel that repeated without announcing a finished run", () => {
        expect(describeLoopStop("text")).toMatch(/reply/)
        expect(describeLoopStop("reasoning")).toMatch(/reasoning/)
        for (const message of [describeLoopStop("text"), describeLoopStop("reasoning")]) {
            expect(message).not.toMatch(/cancelled|failed/)
        }
    })

    it("folds one correction into the reply it interrupted", () => {
        const conversation = [
            { role: "user" as const, content: [{ type: "text" as const, text: "List the files" }] },
            { role: "assistant" as const, content: [{ type: "text" as const, text: "Listing." }] },
            { role: "user" as const, content: [{ type: "text" as const, text: "tool results" }] },
        ]
        appendLoopStopRecovery(conversation, [], "text")

        expect(conversation).toHaveLength(3)
        const last = conversation[2]
        assert.equal(last.role, "user")
        const texts = (last.content as Array<{ text?: string }>).map((block) => block.text).filter(Boolean)
        expect(texts).toEqual(["tool results", formatResponse.generationLoopWarning({ channel: "text" })])
        // The dropped reply is never written back, so no assistant turn is invented.
        expect(conversation.filter((message) => message.role === "assistant")).toHaveLength(1)
    })

    it("keeps provider-executed work that cannot be asked for again", () => {
        const hosted = [{ type: "server_tool_use", id: "hosted-1", name: "web_search" } as unknown as ClineAssistantContent]
        const conversation = [{ role: "user" as const, content: [{ type: "text" as const, text: "tool results" }] }]
        appendLoopStopRecovery(conversation, hosted, "reasoning")

        expect(conversation.map((message) => message.role)).toEqual(["user", "assistant", "user"])
        const hostedTurn = conversation[1].content as Array<{ id?: string; type: string }>
        expect(hostedTurn.map((block) => block.id)).toContain("hosted-1")
        // Nothing the dropped reply said survives; only the executed call does.
        expect(hostedTurn.some((block) => block.type === "text")).toBe(false)
        expect(textOf(conversation[2])).toBe(formatResponse.generationLoopWarning({ channel: "reasoning" }))
    })
})

describe("SubagentRunner generation loop", () => {
    useSubagentRunnerTestLifecycle()

    it("stops the repeating reply, corrects it once, and finishes in the same run", async () => {
        const abort = vi.fn()
        const createMessage = vi
            .fn()
            .mockImplementationOnce(async function* () {
                yield { type: "usage", inputTokens: 120, outputTokens: 60 }
                yield { type: "text", text: LOOP_TEXT.slice(0, 300) }
                yield { type: "text", text: LOOP_TEXT.slice(300) }
                // The transport reports the abort this runner requested.
                throw Object.assign(new Error("Request was aborted"), { name: "AbortError" })
            })
            .mockImplementationOnce(async function* () {
                yield* completionChunks("done")
            })
        prepareSuite()
        stubApiHandler(createMessage, 200_000, false, abort)

        const progress: Array<Record<string, unknown>> = []
        const result = await new SubagentRunner(createTaskConfig(false)).run("List files", (update) => {
            progress.push(update as unknown as Record<string, unknown>)
        })

        assert.equal(result.status, "completed", `run reported: ${result.error ?? "no error"}`)
        assert.equal(result.result, "done")
        // One request was stopped and one continuation was asked for.
        assert.equal(createMessage.mock.calls.length, 2)
        assert.equal(abort.mock.calls.length, 1)
        const correction = formatResponse.generationLoopWarning({ channel: "text" })
        const second = requestText(createMessage, 1)
        expect(second.split(correction)).toHaveLength(2)
        // The dropped reply is neither replayed nor reused as the run's narrative.
        expect(second).not.toContain(LOOP_UNIT)
        // Usage already observed stays settled.
        expect(result.stats.inputTokens).toBeGreaterThanOrEqual(120)
        expect(result.stats.outputTokens).toBeGreaterThanOrEqual(60)
        // The notice is progress, never a terminal status.
        const notices = progress.filter((update) => typeof update.error === "string")
        expect(notices).toHaveLength(1)
        expect(notices[0].status).toBeUndefined()
        expect(progress.filter((update) => update.status === "failed")).toHaveLength(0)
    })

    it("stops repeating reasoning without replaying a thinking block", async () => {
        const abort = vi.fn()
        const createMessage = vi
            .fn()
            .mockImplementationOnce(async function* () {
                yield { type: "reasoning", reasoning: LOOP_TEXT }
                throw Object.assign(new Error("Request was aborted"), { name: "AbortError" })
            })
            .mockImplementationOnce(async function* () {
                yield* completionChunks("reasoned")
            })
        prepareSuite()
        stubApiHandler(createMessage, 200_000, false, abort)

        const result = await new SubagentRunner(createTaskConfig(false)).run("Think", () => {})

        assert.equal(result.status, "completed", `run reported: ${result.error ?? "no error"}`)
        assert.equal(abort.mock.calls.length, 1)
        const second = requestText(createMessage, 1)
        expect(second).toContain(formatResponse.generationLoopWarning({ channel: "reasoning" }))
        expect(second).not.toContain(LOOP_UNIT)
        const secondMessages = createMessage.mock.calls[1][1] as Array<{ content: Array<{ type: string }> }>
        expect(secondMessages.flatMap((message) => message.content).some((block) => block.type === "thinking")).toBe(false)
    })

    it("lets a parent cancel outrank the stop", async () => {
        const abort = vi.fn()
        let runner: SubagentRunner | undefined
        const createMessage = vi.fn().mockImplementation(async function* () {
            // The parent cancels first, and the attempt then repeats: the cancel owns
            // the outcome, so the run must end rather than resume with a correction.
            await runner?.abort()
            yield { type: "text", text: LOOP_TEXT }
            throw Object.assign(new Error("Request was aborted"), { name: "AbortError" })
        })
        prepareSuite()
        stubApiHandler(createMessage, 200_000, false, abort)
        runner = new SubagentRunner(createTaskConfig(false))

        const progress: Array<Record<string, unknown>> = []
        const result = await runner.run("List files", (update) => {
            progress.push(update as unknown as Record<string, unknown>)
        })

        assert.equal(result.status, "cancelled", `run reported: ${result.error ?? "no error"}`)
        assert.equal(createMessage.mock.calls.length, 1)
        expect(progress.at(-1)?.status).toBe("cancelled")
    })

    it("does not trip on a legitimate repetition of fenced data", async () => {
        const abort = vi.fn()
        const fenced = ["```text", ...Array<string>(40).fill(LOOP_UNIT), "```"].join("\n")
        const createMessage = vi.fn().mockImplementationOnce(async function* () {
            yield { type: "text", text: fenced }
            yield* completionChunks("listed")
        })
        prepareSuite()
        stubApiHandler(createMessage, 200_000, false, abort)

        const result = await new SubagentRunner(createTaskConfig(false)).run("Show the data", () => {})

        assert.equal(result.status, "completed")
        assert.equal(abort.mock.calls.length, 0)
        assert.equal(createMessage.mock.calls.length, 1)
    })
})

import { readContextTokens } from "@core/context/context-management/context-pressure"
import { findLast } from "@shared/array"
import { combineApiRequests } from "@shared/combineApiRequests"
import { combineCommandSequences } from "@shared/combineCommandSequences"
import type { UiMessage } from "@shared/ExtensionMessage"
import { describe, expect, it, vi } from "vitest"
import { readLatestContextTokens } from "../contextUsage"

const task = (): UiMessage => ({ ts: 0, type: "say", say: "task", text: "Do the thing" })

const started = (ts: number, payload: unknown, extra: Partial<UiMessage> = {}): UiMessage => ({
    ts,
    type: "say",
    say: "api_req_started",
    text: JSON.stringify(payload),
    ...extra,
})

const finished = (ts: number, payload: unknown, extra: Partial<UiMessage> = {}): UiMessage => ({
    ts,
    type: "say",
    say: "api_req_finished",
    text: JSON.stringify(payload),
    ...extra,
})

/**
 * The pipeline this reader replaces, kept whole so equivalence is measured.
 *
 * It is the exact production sequence the environment used: combine command
 * sequences, combine API requests, then take the newest request that reported
 * a positive occupancy.
 */
function legacyLatestContextTokens(clineMessages: UiMessage[]): number {
    const messages = combineApiRequests(combineCommandSequences(clineMessages.slice(1)))
    const last = findLast(messages, (message) => message.say === "api_req_started" && readContextTokens(message.text) > 0)
    return last ? readContextTokens(last.text) : 0
}

describe("readLatestContextTokens pairing", () => {
    it("reads the newest request that reported a positive occupancy", () => {
        const messages = [task(), started(1, { tokensIn: 1_000 }), finished(2, { tokensOut: 500 })]

        expect(readLatestContextTokens(messages)).toBe(1_500)
        expect(legacyLatestContextTokens(messages)).toBe(1_500)
    })

    it("lets the finished row restate a started field, and fills the fields it omits", () => {
        const messages = [task(), started(1, { tokensIn: 100, cacheReads: 80 }), finished(2, { tokensOut: 20 })]
        const restated = [task(), started(1, { tokensIn: 100, tokensOut: 7 }), finished(2, { tokensOut: 20 })]

        expect(readLatestContextTokens(messages)).toBe(200)
        // The finished row wins the restated field, so the 7 above is not counted.
        expect(legacyLatestContextTokens(messages)).toBe(200)
        expect(readLatestContextTokens(restated)).toBe(120)
        expect(legacyLatestContextTokens(restated)).toBe(120)
    })

    it("ignores a newest pair that reports no occupancy and keeps reading backwards", () => {
        const zeroed = [
            task(),
            started(1, { tokensIn: 50 }),
            finished(2, {}),
            started(3, { tokensIn: 10 }),
            finished(4, { tokensIn: 0 }),
        ]
        const negative = [task(), started(1, { tokensIn: 40 }), finished(2, {}), started(3, { tokensIn: -5 })]
        const unpaired = [task(), started(1, { tokensIn: 40 }), finished(2, {}), started(3, { tokensIn: -5 })]

        expect(readLatestContextTokens(zeroed)).toBe(50)
        expect(readLatestContextTokens(negative)).toBe(40)
        expect(readLatestContextTokens(unpaired)).toBe(40)
    })

    it("keeps a request interleaved between a pair separate from that pair", () => {
        // The first request consumes the only finished row and jumps past it, so the
        // second request is never paired. Reading backwards must not pair them.
        const messages = [task(), started(1, { tokensIn: 10 }), started(2, { tokensIn: 99 }), finished(3, { tokensOut: 1 })]

        expect(readLatestContextTokens(messages)).toBe(99)
        expect(legacyLatestContextTokens(messages)).toBe(99)
    })

    it("reads the first pair recorded for a timestamp on every row that carries it", () => {
        const messages = [
            task(),
            started(1, { tokensIn: 10 }),
            finished(2, { tokensOut: 20 }),
            started(1, { tokensIn: 99 }),
            finished(4, { tokensOut: 40 }),
        ]

        expect(readLatestContextTokens(messages)).toBe(30)
        expect(legacyLatestContextTokens(messages)).toBe(30)
    })

    it("leaves a request that is not a say row unpaired", () => {
        const messages: UiMessage[] = [
            task(),
            started(1, { tokensIn: 10 }),
            finished(2, {}),
            { ts: 3, type: "ask", say: "api_req_started", text: JSON.stringify({ tokensIn: 77 }) },
        ]

        expect(readLatestContextTokens(messages)).toBe(77)
        expect(legacyLatestContextTokens(messages)).toBe(77)
    })

    it("keeps the payload of an ask row that reuses a paired timestamp", () => {
        // The output pass rewrote only `say` rows, so the trailing ask row kept its
        // own payload even though its timestamp had already been paired.
        const messages: UiMessage[] = [
            task(),
            started(5, { tokensIn: 10 }),
            finished(6, { tokensOut: 20 }),
            { ts: 5, type: "ask", say: "api_req_started", text: JSON.stringify({ tokensIn: 77 }) },
        ]

        expect(legacyLatestContextTokens(messages)).toBe(77)
        expect(readLatestContextTokens(messages)).toBe(77)
    })

    it("repeats a pair on a say row that arrives after its finish", () => {
        const messages = [task(), started(1, { tokensIn: 10 }), finished(2, { tokensOut: 20 }), started(1, { tokensIn: 999 })]

        expect(legacyLatestContextTokens(messages)).toBe(30)
        expect(readLatestContextTokens(messages)).toBe(30)
    })

    it("pairs across a command output row that the command transform removes", () => {
        const messages: UiMessage[] = [
            task(),
            started(1, { tokensIn: 10 }),
            { ts: 2, type: "say", say: "command_output", commandTs: 9, text: "output" },
            finished(3, { tokensOut: 20 }),
        ]

        expect(legacyLatestContextTokens(messages)).toBe(30)
        expect(readLatestContextTokens(messages)).toBe(30)
    })

    it("leaves a request unpaired when its finish became a command row", () => {
        // The command transform rewrites the finish into the later plain command
        // row of its timestamp, which no longer finishes anything.
        const messages: UiMessage[] = [
            task(),
            started(1, { tokensIn: 10 }),
            { ts: 2, type: "say", say: "api_req_finished", ask: "command", text: "ls" },
            { ts: 2, type: "ask", ask: "command", text: "ls again" },
        ]

        expect(legacyLatestContextTokens(messages)).toBe(10)
        expect(readLatestContextTokens(messages)).toBe(10)
    })

    it("fails on a malformed pair that a newer request supersedes", () => {
        const messages = [
            task(),
            started(1, {}, { text: "{bad" }),
            finished(2, {}),
            started(3, { tokensIn: 10 }),
            finished(4, {}),
        ]

        expect(() => legacyLatestContextTokens(messages)).toThrow(SyntaxError)
        expect(() => readLatestContextTokens(messages)).toThrow(SyntaxError)
    })

    it("fails on a malformed payload of a repeated timestamp", () => {
        const messages = [
            task(),
            started(1, { tokensIn: 10 }),
            finished(2, {}),
            started(1, {}, { text: "{bad" }),
            finished(4, {}),
        ]

        expect(() => legacyLatestContextTokens(messages)).toThrow(SyntaxError)
        expect(() => readLatestContextTokens(messages)).toThrow(SyntaxError)
    })

    it("drops a request row that command combining removes as command output", () => {
        const messages: UiMessage[] = [
            task(),
            started(1, { tokensIn: 10 }, { ask: "command_output", commandTs: 9 }),
            started(2, { tokensIn: 5 }),
        ]

        expect(readLatestContextTokens(messages)).toBe(5)
        expect(legacyLatestContextTokens(messages)).toBe(5)
    })

    it("keeps the usage of a mixed command and request row", () => {
        const messages: UiMessage[] = [
            task(),
            started(1, { tokensIn: 10 }, { ask: "command" }),
            { ts: 2, type: "say", say: "command_output", commandTs: 1, text: "output" },
        ]

        expect(readLatestContextTokens(messages)).toBe(10)
        expect(legacyLatestContextTokens(messages)).toBe(10)
    })

    it("lets a later command row that reuses a timestamp replace the mixed row", () => {
        const messages: UiMessage[] = [
            task(),
            started(1, { tokensIn: 10 }, { ask: "command" }),
            { ts: 1, type: "ask", ask: "command", text: "plain command" },
        ]

        expect(readLatestContextTokens(messages)).toBe(0)
        expect(legacyLatestContextTokens(messages)).toBe(0)
    })

    it("ignores an unpaired malformed row but keeps a paired one failing", () => {
        const unpaired = [task(), started(1, {}, { text: "{bad" })]
        const paired = [task(), started(1, {}, { text: "{bad" }), finished(2, {})]

        expect(readLatestContextTokens(unpaired)).toBe(0)
        expect(legacyLatestContextTokens(unpaired)).toBe(0)
        expect(() => readLatestContextTokens(paired)).toThrow(SyntaxError)
        expect(() => legacyLatestContextTokens(paired)).toThrow(SyntaxError)
    })

    it("reads the same value after a truncate and a restore of the conversation", () => {
        const messages = [
            task(),
            started(1, { tokensIn: 100 }),
            finished(2, { tokensOut: 50 }),
            started(3, { tokensIn: 300 }),
            finished(4, { tokensOut: 200 }),
        ]
        const truncated = messages.slice(0, 3)

        expect(readLatestContextTokens(truncated)).toBe(150)
        expect(legacyLatestContextTokens(truncated)).toBe(150)
        expect(readLatestContextTokens(messages)).toBe(500)
        expect(legacyLatestContextTokens(messages)).toBe(500)
    })
})

/**
 * A long conversation of paired requests.
 *
 * @param pairs How many request/finish pairs to append.
 * @returns The conversation, starting with its task row.
 */
function longConversation(pairs: number): UiMessage[] {
    const body = `synthetic request ${"x".repeat(4_000)}`
    const messages: UiMessage[] = [task()]
    for (let index = 0; index < pairs; index++) {
        messages.push(started(index * 2 + 1, { request: body, tokensIn: 10 }))
        messages.push(finished(index * 2 + 2, { tokensOut: 5 }))
    }
    return messages
}

describe("readLatestContextTokens work", () => {
    it("parses both sides of every pair, exactly as the pipeline did", () => {
        // The saving is allocation, not parsing: every pair the pipeline merged is
        // still parsed, so a malformed pair fails whichever reader is used.
        const messages = longConversation(2_000)
        const finishedPayload = JSON.stringify({ tokensOut: 5 })
        const parse = vi.spyOn(JSON, "parse")
        try {
            expect(readLatestContextTokens(messages)).toBe(15)
            const finishedSides = parse.mock.calls.filter(([input]) => input === finishedPayload).length
            expect(finishedSides).toBe(2_000)
            expect(parse.mock.calls.length).toBeGreaterThanOrEqual(4_000)
        } finally {
            parse.mockRestore()
        }
    })

    it("parses only the answer when no request is paired", () => {
        const messages: UiMessage[] = [task()]
        for (let index = 0; index < 2_000; index++) messages.push(started(index + 1, { tokensIn: index % 2 }))

        const parse = vi.spyOn(JSON, "parse")
        try {
            expect(readLatestContextTokens(messages)).toBe(1)
            // An unpaired request answers with its own text, and the backward scan
            // stops at the first positive one.
            expect(parse.mock.calls.length).toBeLessThanOrEqual(1)
        } finally {
            parse.mockRestore()
        }
    })

    it("agrees with the pipeline on a long conversation and leaves the input untouched", () => {
        const messages = longConversation(500)
        const snapshot = messages.map((message) => ({ ...message }))

        expect(readLatestContextTokens(messages)).toBe(legacyLatestContextTokens(messages))
        expect(messages).toEqual(snapshot)
    })
})

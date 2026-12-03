import { describe, expect, it } from "vitest"
import { createGenerationLoopDetector, readableReasoning } from "../generation-loop-detector"

/** A natural unit with no internal period, shaped like the failing E2E segment. */
const PARAGRAPH = "I should inspect the same evidence before choosing the next action.\n"

/** Sixty-four distinct characters: any shorter period is impossible by construction. */
const DISTINCT = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz~|"

/**
 * A fragment of exactly `segments * 32` characters whose only period is itself.
 *
 * Every 32-character segment starts with a marker carrying its own index, so a
 * shift by any proper number of segments misaligns the markers and a shift
 * inside a segment misaligns characters. Nothing but the full length repeats.
 */
function buildPeriod(segments: number): string {
    let unit = ""
    for (let index = 0; index < segments; index += 1) {
        unit += `#${index.toString(36).padStart(3, "0")}${"abcdefghijklmnopqrstuvwxyz01".slice(0, 28)}`
    }
    return unit
}

/**
 * A prose body with no repetition at all.
 *
 * Every sentence mentions its own index twice, so no two sentences are alike and
 * no suffix of the text can be a period of it. This is the independent oracle a
 * loop must be found *after*, rather than a loop disguised as a prefix.
 */
function freshProse(chars: number): string {
    let text = ""
    for (let index = 0; text.length < chars; index += 1) {
        text += `Sentence ${index} weighs the option ${index} against option ${index + 1} and moves on.\n`
    }
    return text.slice(0, chars)
}

/** Feed one string in fixed-size pieces, as a socket would. */
function feedInPieces(
    detector: ReturnType<typeof createGenerationLoopDetector>,
    channel: "text" | "reasoning",
    content: string,
    size: number,
) {
    let verdict: ReturnType<typeof detector.observe>
    for (let offset = 0; offset < content.length; offset += size) {
        const piece = content.slice(offset, offset + size)
        verdict = detector.observe(channel, piece) ?? verdict
    }
    return verdict
}

describe("generation loop detector", () => {
    it("reports a paragraph repeated across many small chunks", () => {
        const detector = createGenerationLoopDetector()
        const verdict = feedInPieces(detector, "text", PARAGRAPH.repeat(60), 7)

        expect(verdict).toBeDefined()
        expect(verdict?.channel).toBe("text")
        expect(verdict?.unitLength).toBeLessThanOrEqual(PARAGRAPH.length)
        expect((verdict?.unitLength ?? 0) * (verdict?.repetitions ?? 0)).toBeGreaterThanOrEqual(512)
        expect(verdict?.repetitions).toBeGreaterThanOrEqual(8)
    })

    it("reports the exact period when the unit has no shorter one", () => {
        const detector = createGenerationLoopDetector()
        const verdict = detector.observe("text", DISTINCT.repeat(40))

        expect(verdict).toMatchObject({ unitLength: DISTINCT.length, channel: "text" })
    })

    it("detects a loop inside one oversized chunk without scanning all of it", () => {
        const detector = createGenerationLoopDetector()
        const chunk = PARAGRAPH.repeat(800)

        const verdict = detector.observe("reasoning", chunk)

        expect(verdict).toBeDefined()
        // The window plus one stride bounds how far the scan may run, whatever the chunk size.
        expect(verdict?.observedChars).toBeLessThan(16_384 + 512)
        expect(verdict?.observedChars).toBeLessThan(chunk.length / 4)
    })

    it("detects a loop that starts in the middle of an oversized chunk", () => {
        // The prefix must not repeat: `DISTINCT.repeat(80)` was already a loop, so
        // a verdict on it proved nothing about finding the later one.
        const prefix = freshProse(6_000)
        const content = prefix + PARAGRAPH.repeat(400)
        const verdict = createGenerationLoopDetector().observe("text", content)

        expect(verdict).toBeDefined()
        expect(verdict?.unitLength).toBeLessThanOrEqual(PARAGRAPH.length)
        // Reported after the boring prefix, and before the whole chunk is walked.
        expect(verdict?.observedChars).toBeGreaterThan(prefix.length)
        expect(verdict?.observedChars).toBeLessThan(content.length)
    })

    it("detects the same loop for every chunk split, including a trailing partial copy", () => {
        // A provider stops at the offset it reached, so the repetition must not need
        // to end on a complete copy of the unit.
        const content = PARAGRAPH.repeat(40) + PARAGRAPH.slice(0, 23)
        for (const size of [1, 2, 3, 5, 7, 13, 64, 127, 1_000]) {
            const verdict = feedInPieces(createGenerationLoopDetector(), "text", content, size)
            expect(verdict, `chunk size ${size}`).toBeDefined()
        }
    })

    it("detects a loop whose characters arrive one at a time", () => {
        const verdict = feedInPieces(createGenerationLoopDetector(), "reasoning", PARAGRAPH.repeat(20), 1)
        expect(verdict?.channel).toBe("reasoning")
    })

    it("reports once per channel and re-arms only on reset", () => {
        const detector = createGenerationLoopDetector()
        const content = PARAGRAPH.repeat(20)

        const first = detector.observe("text", content)
        expect(first).toBeDefined()
        expect(detector.observe("text", content)).toBeUndefined()

        detector.reset()
        const second = detector.observe("text", content)
        expect(second).toBeDefined()
        expect(second?.observedChars).toBe(first?.observedChars)
    })

    it("keeps text and reasoning as independent states", () => {
        const detector = createGenerationLoopDetector()
        const unit = PARAGRAPH.slice(0, 20)

        expect(detector.observe("text", unit.repeat(15))).toBeUndefined()
        // 300 characters reached reasoning only: a shared state would already hold 600.
        expect(detector.observe("reasoning", unit.repeat(15))).toBeUndefined()

        const textVerdict = detector.observe("text", unit.repeat(15))
        expect(textVerdict).toMatchObject({ channel: "text" })
        // 600 text characters were fed, and the verdict names the point it was recognised.
        expect(textVerdict?.observedChars).toBeGreaterThanOrEqual(512)
        expect(textVerdict?.observedChars).toBeLessThanOrEqual(600)
        // Text tripping must not silence reasoning, which has only seen 300 characters.
        expect(detector.observe("reasoning", unit.repeat(15))).toMatchObject({ channel: "reasoning" })
    })

    it("still reports a sustained short stutter instead of ignoring it forever", () => {
        const detector = createGenerationLoopDetector()
        const verdict = detector.observe("text", "the ".repeat(400))

        expect(verdict).toBeDefined()
        expect((verdict?.unitLength ?? 0) * (verdict?.repetitions ?? 0)).toBeGreaterThanOrEqual(512)
    })

    it("does not report a stutter far below the repeated-character gate", () => {
        expect(createGenerationLoopDetector().observe("text", "the ".repeat(120))).toBeUndefined()
        expect(createGenerationLoopDetector().observe("text", "-".repeat(300))).toBeUndefined()
        expect(createGenerationLoopDetector().observe("text", "  - item\n".repeat(50))).toBeUndefined()
    })

    it("does not report the format repeats that ordinary prose produces", () => {
        const detector = createGenerationLoopDetector()

        expect(detector.observe("text", `As noted:\n\n${"> Prefer the smallest coherent change.\n".repeat(2)}\n`)).toBeUndefined()
        expect(detector.observe("text", `${"| a | b |\n".repeat(40)}`)).toBeUndefined()
        expect(detector.observe("text", `${"---\n".repeat(100)}`)).toBeUndefined()
        expect(detector.observe("text", `${"\t\treturn null\n".repeat(30)}`)).toBeUndefined()
    })

    it("treats an unfenced fixture of structured lines as the data the model was asked for", () => {
        // The reported defect: a checklist the user requested, written with no fence
        // around it. Every line is a list item, a table row or code, so the unit is
        // output the request asked for, not a stalled sentence.
        expect(createGenerationLoopDetector().observe("text", `${"- [ ] verify the item\n".repeat(40)}`)).toBeUndefined()
        expect(createGenerationLoopDetector().observe("text", `${"| name | value |\n".repeat(40)}`)).toBeUndefined()
        expect(createGenerationLoopDetector().observe("text", `${"  const expected = 0\n".repeat(40)}`)).toBeUndefined()
        expect(createGenerationLoopDetector().observe("text", `${"return null;\n".repeat(60)}`)).toBeUndefined()
    })

    it("reports unfenced identical plain sentences once they pass the gate", () => {
        // No fence, no structural marker: recurrent prose is exactly the failure
        // this detector exists for. The indistinguishable boundary is documented.
        expect(createGenerationLoopDetector().observe("text", PARAGRAPH.repeat(40))).toBeDefined()
    })

    it("does not report prose that keeps adding information", () => {
        const detector = createGenerationLoopDetector()
        let content = ""
        for (let step = 0; step < 3_000; step += 1) content += `Step ${step}: item ${step * 7} rules out option ${step}.\n`

        expect(detector.observe("reasoning", content)).toBeUndefined()
        expect(detector.observe("text", content)).toBeUndefined()
    })

    it("treats a legal repetition inside a fenced code block as data", () => {
        const detector = createGenerationLoopDetector()
        const fixture = "const expected = 0;\n".repeat(1_600)

        expect(detector.observe("text", `Here is the fixture.\n\`\`\`ts\n${fixture}`)).toBeUndefined()
        expect(detector.observe("text", `\`\`\`\n`)).toBeUndefined()
    })

    it("resumes judging prose once the fence has closed", () => {
        const detector = createGenerationLoopDetector()
        const fixture = "const expected = 0;\n".repeat(1_600)

        expect(detector.observe("text", `\`\`\`ts\n${fixture}\`\`\`\n`)).toBeUndefined()
        // Code stays data even without its fence; recurrent prose after the block
        // is the failure again, so closing the fence must not mute the channel.
        expect(detector.observe("text", PARAGRAPH.repeat(60))).toBeDefined()
    })

    it("detects prose again after a reset even when the previous attempt left a fence open", () => {
        // The reported defect: `reset()` cleared the channels but not the fence, so
        // the retry's prose was treated as code forever and the text channel could
        // never report again.
        const detector = createGenerationLoopDetector()

        expect(detector.observe("text", "Here is the fixture.\n```ts\n")).toBeUndefined()
        detector.reset()
        expect(detector.observe("text", PARAGRAPH.repeat(60))).toBeDefined()
    })

    it("re-reads a fence opened after a reset", () => {
        const detector = createGenerationLoopDetector()

        expect(detector.observe("text", "```ts\n")).toBeUndefined()
        detector.reset()
        // A fresh attempt opens its own fence, and data inside it stays legal.
        expect(detector.observe("text", `Notes first.\n\`\`\`ts\n${"const expected = 0;\n".repeat(1_600)}`)).toBeUndefined()
        // Closing it re-arms the prose judgement.
        expect(detector.observe("text", `\`\`\`\n${PARAGRAPH.repeat(60)}`)).toBeDefined()
    })

    it("recognises a fence delimiter split across chunks and a long info string", () => {
        const detector = createGenerationLoopDetector()
        const fixture = "const expected = 0;\n".repeat(1_600)
        const opening = '```typescript title="src/example/generated-fixture.ts"\n'

        // Split the opening delimiter itself, then the info line, then the data.
        const content = `Here it is.\n${opening}${fixture}\`\`\`\n`
        expect(feedInPieces(detector, "text", content, 2)).toBeUndefined()

        // The same data with no fence at all is still structured output.
        expect(createGenerationLoopDetector().observe("text", fixture)).toBeUndefined()
    })

    it("judges reasoning on its readable text even when it looks fenced", () => {
        const detector = createGenerationLoopDetector()
        const verdict = detector.observe("reasoning", `\`\`\`ts\n${"const expected = 0;\n".repeat(1_600)}`)

        expect(verdict).toBeDefined()
        expect(verdict?.channel).toBe("reasoning")
    })

    it("detects the exact unit the generation-recovery failure reproduced", () => {
        // Pinned so the calibrated defaults stay auditable against the host failure:
        // the E2E segment, 119 characters, streamed 800 times as one readable chunk.
        const stuck =
            "E2E_STUCK_SEGMENT: I should inspect the same evidence before choosing the next action. No new conclusion is available.\n"
        expect(stuck).toHaveLength(119)

        const verdict = createGenerationLoopDetector().observe("reasoning", stuck.repeat(800))

        expect(verdict).toMatchObject({ channel: "reasoning", unitLength: 119 })
        // Eight copies need 952 characters; one stride of slack is the whole lag.
        expect(verdict?.observedChars).toBeLessThanOrEqual(952 + 256)
    })

    it("does not treat repeated tool-argument data as repetitive prose", () => {
        // The legal-repeat E2E case: a generated fixture the model was asked to return.
        // Tool arguments never reach the detector, and inside a fence the data is legal.
        const data = "const expected = 0;\n".repeat(1_600)
        expect(createGenerationLoopDetector().observe("text", `\`\`\`ts\n${data}\`\`\`\n`)).toBeUndefined()
    })

    it("bounds the work for a large chunk that never loops", () => {
        const detector = createGenerationLoopDetector()
        let content = ""
        for (let step = 0; content.length <= 100_000; step += 1) content += `Line ${step} keeps moving: value ${step * 13}.\n`

        const startedAt = performance.now()
        expect(detector.observe("text", content)).toBeUndefined()
        // A per-check full-window scan would multiply this by the window size; the
        // threshold is loose enough not to depend on the machine, tight enough to
        // fail a quadratic implementation.
        expect(performance.now() - startedAt).toBeLessThan(2_000)
    })

    it("gates on repeated characters, not on a fixed number of copies", () => {
        // Calibration record for the shipped defaults (minRepetitions 8,
        // minRepeatedChars 512, minUnitLength 8).
        const short = "I should inspect the\n"
        expect(short).toHaveLength(21)

        // 24 copies are 504 characters of one sentence: below the gate, silent.
        expect(createGenerationLoopDetector().observe("text", short.repeat(24))).toBeUndefined()
        // The same sentence sustained past the gate is a loop, so a short period
        // is never ignored for being short.
        expect(createGenerationLoopDetector().observe("text", short.repeat(200))).toBeDefined()

        // A 68-character paragraph: 5 copies are 340 characters, still silent.
        expect(PARAGRAPH).toHaveLength(68)
        expect(createGenerationLoopDetector().observe("text", PARAGRAPH.repeat(5))).toBeUndefined()
        // 30 copies trip, and the verdict is reached long before the end.
        expect(createGenerationLoopDetector().observe("text", PARAGRAPH.repeat(30))).toBeDefined()
    })

    it("classifies repeated data the same however the period is aligned", () => {
        // Regression: the repeated region starts wherever the provider stopped, so
        // it can begin mid-sentence and carry a single leading space. That was read
        // as markdown indentation, which turned ordinary repeated prose into "data"
        // and silently disarmed the text channel.
        const prose = PARAGRAPH.repeat(2)
        for (const offset of [0, 1, 4, 17]) {
            const rotated = prose.slice(offset, offset + PARAGRAPH.length)
            const verdict = createGenerationLoopDetector().observe("text", rotated.repeat(60))
            expect(verdict, `offset ${offset}`).toBeDefined()
            expect(verdict?.channel).toBe("text")
        }

        // The same rotation over structured output stays data: the head and tail
        // fragments of the region are two halves of one line and are rejoined.
        const line = "const expected = 0;\n"
        const data = line.repeat(2)
        for (const offset of [0, 1, 7]) {
            const rotated = data.slice(offset, offset + line.length)
            expect(createGenerationLoopDetector().observe("text", rotated.repeat(60)), `data offset ${offset}`).toBeUndefined()
        }
    })

    it("detects a 96 KB single chunk whose loop begins in its middle", () => {
        // The host shape: one readable chunk of roughly 96 KB holding ordinary text
        // and then the stuck segment, with the prefix carrying no period of its own.
        const prefix = freshProse(40_000)
        const stuck = PARAGRAPH.repeat(Math.ceil(56_000 / PARAGRAPH.length))
        const content = prefix + stuck
        expect(content.length).toBeGreaterThan(96_000)

        const verdict = createGenerationLoopDetector().observe("text", content)

        expect(verdict).toBeDefined()
        expect(verdict?.unitLength).toBeLessThanOrEqual(PARAGRAPH.length)
        // Found after the prefix, and without walking the rest of the chunk.
        expect(verdict?.observedChars).toBeGreaterThan(prefix.length)
        expect(verdict?.observedChars).toBeLessThan(content.length)
    })

    it("detects a unit at the window limit and not one beyond it", () => {
        const detectable = buildPeriod(64)
        expect(detectable).toHaveLength(2_048)
        expect(createGenerationLoopDetector().observe("text", detectable.repeat(8))).toMatchObject({
            unitLength: 2_048,
            repetitions: 8,
        })

        const undetectable = buildPeriod(128)
        expect(undetectable).toHaveLength(4_096)
        expect(createGenerationLoopDetector().observe("text", undetectable.repeat(8))).toBeUndefined()
    })
})

describe("readableReasoning", () => {
    it("rejects every payload that is not readable reasoning text", () => {
        expect(readableReasoning(undefined)).toBeUndefined()
        expect(readableReasoning("")).toBeUndefined()
        expect(readableReasoning("   \n\t ")).toBeUndefined()
        expect(readableReasoning("[REDACTED]")).toBeUndefined()
        expect(readableReasoning(" [REDACTED]\n")).toBeUndefined()
    })

    it("returns readable reasoning unchanged", () => {
        expect(readableReasoning("  compare the two rows\n")).toBe("  compare the two rows\n")
    })
})

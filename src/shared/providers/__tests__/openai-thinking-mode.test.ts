import { describe, expect, it } from "vitest"
import {
    applyThinkingMode,
    PERSISTENT_REASONING_DEADLINE,
    resolvePersistentDeadline,
    resolveThinkingMode,
    selectableThinkingModes,
} from "../openai-thinking-mode"

describe("openai thinking mode", () => {
    it("offers no modes for a model that does not declare persistent reasoning", () => {
        expect(selectableThinkingModes({})).toEqual([])
        expect(selectableThinkingModes({ canDisable: true })).toEqual([])
        expect(resolvePersistentDeadline({ persistentDeadline: "24h" }, {})).toBeUndefined()
    })

    it("omits none when the model cannot disable thinking", () => {
        expect(selectableThinkingModes({ persistentSupported: true, canDisable: false })).toEqual(["effort", "persistent"])
        expect(selectableThinkingModes({ persistentSupported: true, canDisable: true })).toEqual(["none", "effort", "persistent"])
        // An undeclared canDisable keeps the disable option, as other providers already do.
        expect(selectableThinkingModes({ persistentSupported: true })).toContain("none")
    })

    it("never resolves a mode the model does not offer", () => {
        const disabled = { persistentSupported: true, canDisable: false }
        expect(resolveThinkingMode({ enableThinking: false }, disabled)).toBe("effort")
        expect(resolveThinkingMode({ persistentDeadline: "24h" }, disabled)).toBe("persistent")
        expect(resolveThinkingMode({ enableThinking: false }, { persistentSupported: true, canDisable: true })).toBe("none")
    })

    it("clears the fields that belong to the other modes", () => {
        const persistent = applyThinkingMode("persistent", { effort: "high", thinkingBudget: 2048, display: "summary" })
        expect(persistent).toEqual({
            enableThinking: true,
            effort: undefined,
            thinkingBudget: undefined,
            persistentDeadline: PERSISTENT_REASONING_DEADLINE,
            display: "summary",
        })

        const effort = applyThinkingMode("effort", persistent, "medium")
        expect(effort.effort).toBe("medium")
        expect(effort.persistentDeadline).toBeUndefined()

        const none = applyThinkingMode("none", persistent)
        expect(none.enableThinking).toBe(false)
        expect(none.persistentDeadline).toBeUndefined()
        expect(none.display).toBe("summary")
    })

    it("round-trips a Codex mode selection without a public API deadline", () => {
        const facts = { persistentSupported: true, canDisable: false, persistentPreference: "effort" } as const
        const selected = applyThinkingMode("persistent", { effort: "high" }, undefined, "effort")
        expect(resolveThinkingMode(selected, facts)).toBe("persistent")
        expect(resolvePersistentDeadline(selected, facts)).toBeUndefined()
        expect(resolveThinkingMode(applyThinkingMode("effort", selected, "high", "effort"), facts)).toBe("effort")
        expect(resolveThinkingMode(selected, { ...facts, persistentSupported: false })).toBe("effort")
    })

    it("sends the deadline only for a model that declares persistent reasoning", () => {
        const reasoning = { persistentDeadline: "24h" }
        expect(resolvePersistentDeadline(reasoning, { persistentSupported: true, canDisable: false })).toBe("24h")
        // A stale preference must not leak onto a model that never declared the mode.
        expect(resolvePersistentDeadline(reasoning, {})).toBeUndefined()
    })
})

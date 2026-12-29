import {
    DEFAULT_MAX_PARALLEL_SUBAGENTS,
    DEFAULT_MAX_PARALLEL_TOOL_CALLS,
    MAX_PARALLEL_SUBAGENTS,
    MAX_PARALLEL_TOOL_CALLS,
    resolveMaxParallelSubagents,
    resolveMaxParallelToolCalls,
} from "@shared/concurrency-limits"
import { getDefaultValue } from "@shared/storage/state-keys"
import { describe, expect, it } from "vitest"

describe("tool call concurrency limit", () => {
    it("defaults to 128 both before and after settings load", () => {
        expect(resolveMaxParallelToolCalls(undefined)).toBe(128)
        expect(getDefaultValue("maxParallelToolCalls")).toBe(128)
    })

    it("refuses to exceed the maximum the user is offered", () => {
        expect(resolveMaxParallelToolCalls(100, true)).toBe(100)
        expect(resolveMaxParallelToolCalls(129, true)).toBe(128)
        expect(MAX_PARALLEL_TOOL_CALLS).toBe(128)
    })

    it("never resolves to zero, which would stall every turn", () => {
        expect(resolveMaxParallelToolCalls(0, true)).toBe(1)
        expect(resolveMaxParallelToolCalls(-5, true)).toBe(1)
    })

    it("falls back rather than trusting a corrupt persisted value", () => {
        expect(resolveMaxParallelToolCalls(Number.NaN, true)).toBe(DEFAULT_MAX_PARALLEL_TOOL_CALLS)
        expect(resolveMaxParallelToolCalls(Number.POSITIVE_INFINITY, true)).toBe(DEFAULT_MAX_PARALLEL_TOOL_CALLS)
    })

    it("truncates a fractional value instead of rounding past the ceiling", () => {
        expect(resolveMaxParallelToolCalls(4.9, true)).toBe(4)
    })

    it("runs a serial turn one tool at a time regardless of the configured ceiling", () => {
        expect(resolveMaxParallelToolCalls(32, false)).toBe(1)
        expect(resolveMaxParallelToolCalls(undefined, false)).toBe(1)
    })

    it("uses the configured ceiling by default, including a deliberate limit of one", () => {
        expect(resolveMaxParallelToolCalls(1)).toBe(1)
        expect(resolveMaxParallelToolCalls(8)).toBe(8)
    })
})

describe("subagent concurrency limit", () => {
    it("defaults to 64 when nothing was configured", () => {
        expect(resolveMaxParallelSubagents(undefined)).toBe(64)
        expect(DEFAULT_MAX_PARALLEL_SUBAGENTS).toBe(64)
    })

    it("clamps to its own maximum rather than the tool-call one", () => {
        expect(resolveMaxParallelSubagents(1000)).toBe(MAX_PARALLEL_SUBAGENTS)
        expect(resolveMaxParallelSubagents(128)).toBe(64)
    })

    it("never resolves to zero", () => {
        expect(resolveMaxParallelSubagents(0)).toBe(1)
    })

    it("stays independent of serial tool turns", () => {
        expect(resolveMaxParallelSubagents(16)).toBe(16)
        expect(resolveMaxParallelToolCalls(16, false)).toBe(1)
    })

    it("does not move when the tool-call limit changes", () => {
        const before = resolveMaxParallelSubagents(20)
        expect(resolveMaxParallelToolCalls(2, true)).toBe(2)
        expect(resolveMaxParallelSubagents(20)).toBe(before)
    })
})

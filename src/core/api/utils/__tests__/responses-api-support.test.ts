import { flatMeteredPricing } from "@shared/providers/pricing-shape"
import { describe, expect, it } from "vitest"
import { RetriableError } from "@/core/api/retry"
import { OutputLimitExceededError } from "@/core/api/stream/OutputLimitExceededError"
import type { ModelInfo } from "@/shared/api"
import { handleResponsesApiStreamResponse } from "../responses_api_support"

const modelInfo = {
    id: "test-model",
    pricing: flatMeteredPricing(1, 2, 3, 4),
} as unknown as ModelInfo

const usage = {
    input_tokens: 1000,
    input_tokens_details: { cached_tokens: 400, cache_write_tokens: 100 },
    output_tokens: 50,
    output_tokens_details: { reasoning_tokens: 20 },
    total_tokens: 1050,
}

function streamOf(events: readonly unknown[]) {
    return {
        async *[Symbol.asyncIterator]() {
            for (const event of events) yield event
        },
    } as never
}

async function drain(events: readonly unknown[]) {
    const chunks: any[] = []
    let error: unknown
    try {
        for await (const chunk of handleResponsesApiStreamResponse(streamOf(events), modelInfo, 0)) {
            chunks.push(chunk)
        }
    } catch (caught) {
        error = caught
    }
    return { chunks, error }
}

function usageFrom(chunks: readonly any[]) {
    const chunk = chunks.find((entry) => entry.type === "usage")
    expect(chunk, "expected a usage chunk").toBeDefined()
    return chunk
}

describe("handleResponsesApiStreamResponse terminal usage", () => {
    it("reports completed usage as fresh input, cache segments and reasoning", async () => {
        const { chunks, error } = await drain([
            { type: "response.completed", response: { id: "resp_1", status: "completed", usage } },
        ])

        expect(error).toBeUndefined()
        const reported = usageFrom(chunks)
        // input_tokens is the full prompt, so the cached and written segments are split out.
        expect(reported.inputTokens).toBe(1000 - 400 - 100)
        expect(reported.cacheReadTokens).toBe(400)
        expect(reported.cacheWriteTokens).toBe(100)
        expect(reported.outputTokens).toBe(50)
        expect(reported.thoughtsTokenCount).toBe(20)
        expect(reported.stopReason).toBe("end_turn")
    })

    it("reports incomplete usage and carries the incomplete reason as the stop reason", async () => {
        const { chunks, error } = await drain([
            {
                type: "response.incomplete",
                response: { id: "resp_2", status: "incomplete", incomplete_details: { reason: "content_filter" }, usage },
            },
        ])

        expect(error).toBeUndefined()
        const reported = usageFrom(chunks)
        expect(reported.inputTokens).toBe(500)
        expect(reported.outputTokens).toBe(50)
        expect(reported.stopReason).toBe("content_filter")
    })

    it("reports incomplete usage before raising the output-limit error", async () => {
        const { chunks, error } = await drain([
            {
                type: "response.incomplete",
                response: {
                    id: "resp_3",
                    status: "incomplete",
                    incomplete_details: { reason: "max_output_tokens" },
                    usage,
                },
            },
        ])

        expect(error).toBeInstanceOf(OutputLimitExceededError)
        expect(usageFrom(chunks).outputTokens).toBe(50)
    })

    it("reports failed usage before raising the provider failure", async () => {
        const { chunks, error } = await drain([
            {
                type: "response.failed",
                response: {
                    id: "resp_4",
                    status: "failed",
                    error: { code: "server_error", message: "upstream broke" },
                    usage,
                },
            },
        ])

        expect(error).toBeInstanceOf(Error)
        expect((error as Error).name).toBe("ResponsesApiError")
        expect(usageFrom(chunks).inputTokens).toBe(500)
    })

    it("does not claim usage when the terminal payload omits it", async () => {
        const { chunks, error } = await drain([{ type: "response.completed", response: { id: "resp_5", status: "completed" } }])

        expect(error).toBeUndefined()
        expect(chunks.some((entry) => entry.type === "usage")).toBe(false)
    })
})

describe("handleResponsesApiStreamResponse interruption", () => {
    it("raises a retryable error for an error event that arrives before any content", async () => {
        const { error } = await drain([{ type: "error", code: "server_error", message: "boom", param: null, sequence_number: 1 }])

        expect(error).toBeInstanceOf(RetriableError)
        expect((error as Error).message).toContain("boom")
    })

    it("keeps the failed response a gateway sends after an error event", async () => {
        const { chunks, error } = await drain([
            { type: "error", code: "server_error", message: "boom", param: null, sequence_number: 1 },
            {
                type: "response.failed",
                response: {
                    id: "resp_8",
                    status: "failed",
                    error: { code: "server_error", message: "upstream broke" },
                    usage,
                },
            },
        ])

        // The later response.failed carries the attributable failure and the usage, so it
        // decides the outcome instead of the bare error event.
        expect((error as Error).name).toBe("ResponsesApiError")
        expect(usageFrom(chunks).outputTokens).toBe(50)
    })

    it("ends quietly when a gateway closes the stream without a terminal event", async () => {
        const { chunks, error } = await drain([{ type: "response.created", response: { id: "resp_6", status: "in_progress" } }])

        // Compatible gateways close a normal response this way, so it is not a failure.
        expect(error).toBeUndefined()
        expect(chunks.some((entry) => entry.type === "usage")).toBe(false)
    })

    it("refuses to retry an error event that arrives after content reached the caller", async () => {
        const { chunks, error } = await drain([
            {
                type: "response.output_text.delta",
                item_id: "msg_1",
                output_index: 0,
                content_index: 0,
                delta: "partial",
            },
            { type: "error", code: "server_error", message: "boom", param: null, sequence_number: 1 },
        ])

        expect(chunks.some((entry) => entry.type === "text")).toBe(true)
        // A replay would append the same text twice, so the failure stays fatal.
        expect(error).toBeInstanceOf(Error)
        expect(error).not.toBeInstanceOf(RetriableError)
        expect((error as Error).message).toContain("boom")
    })
})

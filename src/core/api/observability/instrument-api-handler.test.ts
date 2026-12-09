import { expect } from "chai"
import { describe, it, vi } from "vitest"
import type { ApiHandler, ApiHandlerContext } from "../ApiHandler"
import { DEFAULT_STREAM_IDLE_TIMEOUT_SECONDS, StreamIdleTimeoutError } from "../stream/stream-idle-watchdog"
import { instrumentApiHandler } from "./instrument-api-handler"

function contextWith(idleTimeoutSeconds?: number): ApiHandlerContext {
    return {
        profile: { provider: "opencode" },
        mode: "act",
        ...(idleTimeoutSeconds === undefined ? {} : { streamIdleTimeoutSeconds: idleTimeoutSeconds }),
    } as ApiHandlerContext
}

/** A handler whose stream never produces anything, which is what a stalled transport looks like. */
function stalledHandler(): { handler: ApiHandler; abort: ReturnType<typeof vi.fn> } {
    const abort = vi.fn()
    const handler = {
        createMessage: () => ({
            [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<unknown>>(() => {}) }),
        }),
        abort,
    } as unknown as ApiHandler
    return { handler, abort }
}

describe("instrumentApiHandler stream liveness", () => {
    it("fails a stream that produces nothing within the configured window and stops its transport", async () => {
        vi.useFakeTimers()
        try {
            const { handler, abort } = stalledHandler()
            const instrumented = instrumentApiHandler(handler, contextWith(1))
            const outcome = instrumented
                .createMessage("system", [])
                .next()
                .then(
                    () => undefined,
                    (error: unknown) => error,
                )

            await vi.advanceTimersByTimeAsync(1_000)

            expect(await outcome).to.be.instanceOf(StreamIdleTimeoutError)
            expect(abort.mock.calls).to.have.length(1)
        } finally {
            vi.useRealTimers()
        }
    })

    it("applies the declared default window when the setting is absent or unusable", async () => {
        vi.useFakeTimers()
        try {
            for (const configured of [undefined, 0, -5]) {
                const { handler, abort } = stalledHandler()
                const instrumented = instrumentApiHandler(handler, contextWith(configured))
                const outcome = instrumented
                    .createMessage("system", [])
                    .next()
                    .then(
                        () => undefined,
                        (error: unknown) => error,
                    )

                await vi.advanceTimersByTimeAsync(DEFAULT_STREAM_IDLE_TIMEOUT_SECONDS * 1_000 - 1)
                expect(abort.mock.calls, `configured=${configured}`).to.have.length(0)
                await vi.advanceTimersByTimeAsync(1)

                expect(await outcome, `configured=${configured}`).to.be.instanceOf(StreamIdleTimeoutError)
                expect(abort.mock.calls, `configured=${configured}`).to.have.length(1)
            }
        } finally {
            vi.useRealTimers()
        }
    })

    it("keeps a stream alive while it keeps producing", async () => {
        vi.useFakeTimers()
        try {
            const abort = vi.fn()
            const handler = {
                createMessage: () => ({
                    [Symbol.asyncIterator]: async function* () {
                        yield { type: "text", text: "first" }
                        await new Promise((resolve) => setTimeout(resolve, 800))
                        yield { type: "text", text: "second" }
                    },
                }),
                abort,
            } as unknown as ApiHandler
            const instrumented = instrumentApiHandler(handler, contextWith(1))
            const chunks: unknown[] = []
            const drained = (async () => {
                for await (const chunk of instrumented.createMessage("system", [])) chunks.push(chunk)
            })()

            await vi.advanceTimersByTimeAsync(2_000)
            await drained

            expect(chunks).to.have.length(2)
            expect(abort.mock.calls).to.have.length(0)
        } finally {
            vi.useRealTimers()
        }
    })

    it("honors a provider's resolveStreamIdleTimeoutMs window over the default 120s timeout", async () => {
        vi.useFakeTimers()
        try {
            const { handler, abort } = stalledHandler()
            handler.resolveStreamIdleTimeoutMs = (configuredMs) => Math.max(configuredMs, 300_000)
            const instrumented = instrumentApiHandler(handler, contextWith(120))
            const outcome = instrumented
                .createMessage("system", [])
                .next()
                .then(
                    () => undefined,
                    (error: unknown) => error,
                )

            await vi.advanceTimersByTimeAsync(299_999)
            expect(abort.mock.calls).to.have.length(0)
            await vi.advanceTimersByTimeAsync(1)

            expect(await outcome).to.be.instanceOf(StreamIdleTimeoutError)
            expect(abort.mock.calls).to.have.length(1)
        } finally {
            vi.useRealTimers()
        }
    })

    it("resets the idle window when onStreamActivity signals transport progress without emitting chunks", async () => {
        vi.useFakeTimers()
        try {
            const abort = vi.fn()
            const handler = {
                createMessage: (
                    _sys: string,
                    _msgs: unknown[],
                    _tools?: unknown[],
                    options?: { onStreamActivity?: () => void },
                ) => ({
                    [Symbol.asyncIterator]: async function* () {
                        await new Promise((resolve) => setTimeout(resolve, 700))
                        options?.onStreamActivity?.()
                        await new Promise((resolve) => setTimeout(resolve, 700))
                        options?.onStreamActivity?.()
                        await new Promise((resolve) => setTimeout(resolve, 700))
                        yield { type: "text", text: "after multi-batch upload" }
                    },
                }),
                abort,
            } as unknown as ApiHandler
            const instrumented = instrumentApiHandler(handler, contextWith(1))
            const chunks: unknown[] = []
            const drained = (async () => {
                for await (const chunk of instrumented.createMessage("system", [])) chunks.push(chunk)
            })()

            await vi.advanceTimersByTimeAsync(2_200)
            await drained

            expect(chunks).to.deep.equal([{ type: "text", text: "after multi-batch upload" }])
            expect(abort.mock.calls).to.have.length(0)
        } finally {
            vi.useRealTimers()
        }
    })
})

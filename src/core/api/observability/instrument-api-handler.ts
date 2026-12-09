import { isSignalRecordingEnabled } from "@/services/telemetry/service/pipeline-port"
import {
    type ProviderAttemptScopeInput,
    type TaskTraceSource,
    taskTraceSource,
} from "@/services/telemetry/service/task-trace-context"
import { Logger } from "@/shared/services/Logger"
import { type ApiAbortReason, ApiHandler, type ApiHandlerContext, type ProviderTelemetryRole } from "../ApiHandler"
import { resolveStreamIdleTimeoutMs, withStreamIdleWatchdog } from "../stream/stream-idle-watchdog"
import type { ApiProviderStreamChunk, ApiStream } from "../transform/stream"
import { ApiUsageAccumulator } from "../transform/usage-accumulator"
import { ApiRequestObservation } from "./api-request-observation"
import { requestMetadata } from "./api-request-snapshot"

/** Preserve handler identity and optional methods; only wrap the owned generation/abort boundary. */
export function instrumentApiHandler(handler: ApiHandler, context: ApiHandlerContext): ApiHandler {
    const send = handler.createMessage.bind(handler)
    const abort = handler.abort?.bind(handler)
    const active = new Set<ApiRequestObservation>()

    handler.createMessage = (...args: Parameters<ApiHandler["createMessage"]>): ApiStream => {
        let stream: ApiStream | undefined
        const start = (): ApiStream => {
            const [, messages, tools, options] = args
            const taskId = options?.taskNamespace ?? context.ulid
            const task = taskTraceSource(taskId)
            const provider = handler.getProviderId?.() ?? context.profile.provider
            // The Profile's custom-model switch is frozen with the provider for every
            // send of this request, so the Usage namespace never depends on a registry.
            const adapter = provider ? { provider, customModel: handler.isCustomModel?.() === true } : undefined
            const attemptScope: ProviderAttemptScopeInput = {
                role: providerTelemetryRole(options),
                logicalRequestId: options?.telemetryRequestId,
                taskAttempt: options?.telemetryAttempt ?? 0,
                ...(adapter ? { adapter } : {}),
            }
            const attemptObserver = task?.providerAttemptObserver?.(attemptScope)
            const configuredTimeoutMs = resolveStreamIdleTimeoutMs(context.streamIdleTimeoutSeconds)
            const providerTimeoutMs = handler.resolveStreamIdleTimeoutMs?.(configuredTimeoutMs)
            const idleTimeoutMs =
                providerTimeoutMs !== undefined && Number.isFinite(providerTimeoutMs) && providerTimeoutMs > 0
                    ? providerTimeoutMs
                    : configuredTimeoutMs
            let resetIdleTimer: (() => void) | undefined
            const invokeSend = (): ApiStream => {
                const [systemPrompt, reqMessages, reqTools, reqOptions] = args
                const nextOptions = {
                    ...reqOptions,
                    onStreamActivity: () => {
                        reqOptions?.onStreamActivity?.()
                        resetIdleTimer?.()
                    },
                }
                return send(systemPrompt, reqMessages, reqTools, nextOptions)
            }
            // A stream that stops producing without failing is never retried on its own, so the
            // silence window is enforced here, once, for every Provider and every owner.
            const watch = (stream: ApiStream): ApiStream =>
                withStreamIdleWatchdog(stream, {
                    idleTimeoutMs,
                    abort: () => handler.abort?.(),
                    subscribeActivity: (reset) => {
                        resetIdleTimer = reset
                        return () => {
                            if (resetIdleTimer === reset) resetIdleTimer = undefined
                        }
                    },
                })
            const bindAttempts = (stream: ApiStream): ApiStream => {
                const bound = attemptObserver
                    ? (ApiHandler.bindProviderAttemptScope(stream, attemptObserver, adapter) as ApiStream)
                    : stream
                return observeExactUsage(bound, task, attemptScope)
            }
            if (!isSignalRecordingEnabled()) return bindAttempts(watch(invokeSend()))
            try {
                const metadata = requestMetadata(handler, context, messages.length, tools?.length ?? 0, options)
                const observation = new ApiRequestObservation(metadata, taskId, () => active.delete(observation))
                active.add(observation)
                return bindAttempts(watch(observation.wrap(invokeSend)))
            } catch {
                Logger.debug("[ApiRequestObservation] Request metadata unavailable")
                return bindAttempts(watch(invokeSend()))
            }
        }
        let closedBeforeStart = false
        return {
            next: (...values: [] | [unknown]) => {
                if (closedBeforeStart) return Promise.resolve({ done: true, value: undefined })
                stream ??= start()
                return stream.next(...values)
            },
            return: (value: unknown) => {
                if (stream) return stream.return(value)
                closedBeforeStart = true
                return Promise.resolve({ done: true, value })
            },
            throw: (error: unknown) => {
                if (stream) return stream.throw(error)
                closedBeforeStart = true
                return Promise.reject(error)
            },
            async [Symbol.asyncDispose]() {
                if (stream) await stream.return(undefined)
                closedBeforeStart = true
            },
            [Symbol.asyncIterator]() {
                return this
            },
        }
    }
    if (abort) {
        // The reason travels with the stop so a runtime-corrected generation is
        // attributed as an owner abort, never as the user cancelling the request.
        handler.abort = (reason?: ApiAbortReason) => {
            for (const observation of active)
                observation.cancel(reason === "generation_loop" ? "generation_loop" : "handler_abort")
            abort(reason)
        }
    }
    return handler
}

function observeExactUsage(stream: ApiStream, task: TaskTraceSource | undefined, scope: ProviderAttemptScopeInput): ApiStream {
    return (async function* () {
        const accumulator = new ApiUsageAccumulator()
        let usageObserved = false
        let cacheUsageReported = false
        let thoughtsTokens = 0
        let totalCost: number | undefined
        let currency: string | undefined
        let completed = false
        try {
            for await (const chunk of stream) {
                if (chunk.type === "usage") {
                    usageObserved = true
                    accumulator.apply(chunk)
                    cacheUsageReported ||= chunk.cacheWriteTokens !== undefined || chunk.cacheReadTokens !== undefined
                    const thoughts = finiteCount(chunk.thoughtsTokenCount)
                    thoughtsTokens = chunk.usageMode === "delta" ? thoughtsTokens + thoughts : Math.max(thoughtsTokens, thoughts)
                    if (typeof chunk.totalCost === "number" && Number.isFinite(chunk.totalCost)) {
                        totalCost = chunk.usageMode === "delta" ? (totalCost ?? 0) + chunk.totalCost : chunk.totalCost
                        currency = chunk.currency
                    }
                }
                yield chunk as ApiProviderStreamChunk
            }
            completed = true
        } finally {
            if (usageObserved) {
                const usage = accumulator.getUsage()
                task?.providerAttemptUsage?.({
                    ...scope,
                    usage: {
                        ...usage,
                        ...(thoughtsTokens > 0 ? { thoughtsTokens } : {}),
                        cacheUsageReported,
                        ...(totalCost === undefined ? {} : { totalCost, currency }),
                    },
                })
            }
            if (completed) task?.providerRequestCompleted?.(scope)
        }
    })()
}

function finiteCount(value: number | undefined): number {
    return Number.isFinite(value) && value !== undefined && value > 0 ? Math.floor(value) : 0
}

function providerTelemetryRole(options: Parameters<ApiHandler["createMessage"]>[3]): ProviderTelemetryRole {
    if (options?.telemetryRole) return options.telemetryRole
    if (options?.generation?.purpose === "compaction" || options?.retryOwner === "compaction") return "compaction"
    if (options?.retryOwner === "subagent") return "subagent"
    return "task"
}

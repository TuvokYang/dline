import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { JsonlJournalWriter } from "@/services/telemetry/journal/jsonl-journal-writer"
import type { TelemetryProviderRegistration } from "@/services/telemetry/providers/capabilities"
import type { OpenTelemetryClientValidConfig } from "@/shared/services/config/otel-config"
import { readJsonWithBackup, writeJsonAtomic } from "@/shared/storage/atomic-file"
import { BoundedJournalReplay, organizationMayReceive } from "./RemoteOtelJournalReplay"
import { REMOTE_CONFIG_OTEL_PROVIDER_ID, RemoteOtelProviderReconciler } from "./RemoteOtelProviderReconciler"

/**
 * Physical bytes read from journal handles, so a cycle's real I/O — not its nominal
 * cursor progress — can be measured against the byte budget.
 */
const physicalReads = vi.hoisted(() => ({ total: 0 }))

vi.mock("node:fs/promises", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs/promises")>()
    return {
        ...actual,
        open: (async (...args: Parameters<typeof actual.open>) => {
            const handle = await actual.open(...args)
            const read = handle.read.bind(handle)
            handle.read = (async (...readArgs: Parameters<typeof read>) => {
                const result = await read(...readArgs)
                physicalReads.total += result.bytesRead
                return result
            }) as typeof read
            return handle
        }) as typeof actual.open,
    }
})

function deferred<T>(): {
    readonly promise: Promise<T>
    readonly resolve: (value: T) => void
    readonly reject: (error: unknown) => void
} {
    let resolve!: (value: T) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<T>((settle, fail) => {
        resolve = settle
        reject = fail
    })
    return { promise, resolve, reject }
}

function config(endpoint: string): OpenTelemetryClientValidConfig {
    return {
        enabled: true,
        logsExporter: "otlp",
        otlpProtocol: "http/json",
        otlpEndpoint: endpoint,
    }
}

function registration(dispose = vi.fn(async () => undefined)): TelemetryProviderRegistration {
    return {
        kind: "registration",
        base: {
            name: REMOTE_CONFIG_OTEL_PROVIDER_ID,
            isEnabled: () => true,
            getSettings: () => ({ hostEnabled: true, level: "all" }),
            forceFlush: async () => undefined,
            dispose,
        },
        sink: { kind: "remote", origin: "organization", channels: ["usage"] },
        capabilities: [],
    }
}

function telemetry(enabled: () => boolean = () => true) {
    return {
        addProvider: vi.fn(),
        removeProvider: vi.fn(),
        isEnabled: vi.fn(enabled),
    }
}

function options(overrides: Record<string, unknown> = {}) {
    return {
        probe: vi.fn(async () => undefined),
        replay: vi.fn(async () => undefined),
        probeTimeoutMs: 1_000,
        healthyProbeIntervalMs: 100,
        initialBackoffMs: 10,
        maxBackoffMs: 40,
        replayIntervalMs: 500,
        replayInitialBackoffMs: 20,
        replayMaxBackoffMs: 80,
        replayTimeoutMs: 1_000,
        ...overrides,
    }
}

async function flushMicrotasks(): Promise<void> {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
}

describe("RemoteOtelProviderReconciler", () => {
    beforeEach(() => vi.useFakeTimers())

    afterEach(() => {
        vi.clearAllTimers()
        vi.useRealTimers()
    })

    it("returns immediately while remote provider construction remains pending", async () => {
        const pending = deferred<TelemetryProviderRegistration | undefined>()
        const service = telemetry()
        const injected = options()
        const reconciler = new RemoteOtelProviderReconciler(service, () => pending.promise, injected)

        expect(reconciler.reconcile(config("http://collector-a"))).toBeUndefined()
        expect(service.addProvider).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(0)

        expect(injected.probe).toHaveBeenCalledOnce()
        // Replay starts once the live route exists; it never precedes or gates attachment.
        expect(injected.replay).not.toHaveBeenCalled()
        expect(service.addProvider).not.toHaveBeenCalled()
        reconciler.clear()
        pending.resolve(undefined)
        await flushMicrotasks()
    })

    it("serializes probes and resumes the newest generation after a stale provider build", async () => {
        const first = deferred<TelemetryProviderRegistration | undefined>()
        const staleDispose = vi.fn(async () => undefined)
        const stale = registration(staleDispose)
        const current = registration()
        const service = telemetry()
        const createProvider = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(current)
        const injected = options()
        const reconciler = new RemoteOtelProviderReconciler(service, createProvider, injected)

        reconciler.reconcile(config("http://collector-old"))
        await vi.advanceTimersByTimeAsync(0)
        expect(createProvider).toHaveBeenCalledOnce()

        reconciler.reconcile(config("http://collector-current"))
        await vi.advanceTimersByTimeAsync(0)
        expect(createProvider).toHaveBeenCalledOnce()

        first.resolve(stale)
        await first.promise
        await flushMicrotasks()
        await vi.advanceTimersByTimeAsync(0)

        expect(staleDispose).toHaveBeenCalledOnce()
        expect(createProvider).toHaveBeenCalledTimes(2)
        expect(createProvider).toHaveBeenLastCalledWith(config("http://collector-current"))
        expect(service.addProvider).toHaveBeenCalledOnce()
        expect(service.addProvider).toHaveBeenCalledWith(current)
    })

    it("suppresses an unavailable route and retries only after exponential backoff", async () => {
        const service = telemetry()
        const remote = registration()
        const probe = vi.fn().mockRejectedValueOnce(new Error("collector unavailable")).mockResolvedValue(undefined)
        const replay = vi.fn(async () => undefined)
        const createProvider = vi.fn(async () => remote)
        const reconciler = new RemoteOtelProviderReconciler(
            service,
            createProvider,
            options({ probe, replay, initialBackoffMs: 10, maxBackoffMs: 40 }),
        )

        reconciler.reconcile(config("http://collector-a"))
        await vi.advanceTimersByTimeAsync(0)

        expect(probe).toHaveBeenCalledOnce()
        expect(replay).not.toHaveBeenCalled()
        expect(createProvider).not.toHaveBeenCalled()
        expect(service.addProvider).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(9)
        expect(probe).toHaveBeenCalledOnce()

        await vi.advanceTimersByTimeAsync(1)
        expect(probe).toHaveBeenCalledTimes(2)
        expect(replay).toHaveBeenCalledOnce()
        expect(service.addProvider).toHaveBeenCalledWith(remote)
    })

    it("detaches an active route when a health probe fails and backs off", async () => {
        const service = telemetry()
        const probe = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("collector disconnected"))
        const reconciler = new RemoteOtelProviderReconciler(
            service,
            async () => registration(),
            options({ probe, healthyProbeIntervalMs: 100, initialBackoffMs: 10 }),
        )

        reconciler.reconcile(config("http://collector-a"))
        await vi.advanceTimersByTimeAsync(0)
        expect(service.addProvider).toHaveBeenCalledOnce()
        service.removeProvider.mockClear()

        await vi.advanceTimersByTimeAsync(100)

        expect(probe).toHaveBeenCalledTimes(2)
        expect(service.removeProvider).toHaveBeenCalledOnce()
        expect(service.removeProvider).toHaveBeenCalledWith(REMOTE_CONFIG_OTEL_PROVIDER_ID)

        await vi.advanceTimersByTimeAsync(9)
        expect(probe).toHaveBeenCalledTimes(2)
    })

    it("keeps the live route attached when a journal replay fails", async () => {
        const service = telemetry()
        const replay = vi.fn().mockRejectedValue(new Error("replay HTTP 500"))
        const probe = vi.fn(async () => undefined)
        const reconciler = new RemoteOtelProviderReconciler(service, async () => registration(), options({ probe, replay }))

        reconciler.reconcile(config("http://collector-a"))
        await vi.advanceTimersByTimeAsync(0)

        expect(service.addProvider).toHaveBeenCalledOnce()
        expect(replay).toHaveBeenCalledOnce()
        expect(service.removeProvider).not.toHaveBeenCalled()

        // The replay failure backs off replay only; the healthy probe keeps its cadence.
        await vi.advanceTimersByTimeAsync(100)
        expect(probe).toHaveBeenCalledTimes(2)
        expect(service.removeProvider).not.toHaveBeenCalled()
        expect(service.addProvider).toHaveBeenCalledOnce()
    })

    it("attaches the live route while a journal replay is still pending", async () => {
        const service = telemetry()
        const hanging = deferred<void>()
        const replay = vi.fn(() => hanging.promise)
        const reconciler = new RemoteOtelProviderReconciler(service, async () => registration(), options({ replay }))

        reconciler.reconcile(config("http://collector-a"))
        await vi.advanceTimersByTimeAsync(0)
        await vi.advanceTimersByTimeAsync(100)

        expect(replay).toHaveBeenCalledOnce()
        expect(service.addProvider).toHaveBeenCalledOnce()
        expect(service.removeProvider).not.toHaveBeenCalled()

        reconciler.clear()
        hanging.resolve(undefined)
        await flushMicrotasks()
        expect(service.removeProvider).toHaveBeenCalledOnce()
    })

    it("keeps replaying while the probe backs off and probing while replay backs off", async () => {
        const service = telemetry()
        const probe = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue(undefined)
        const replay = vi.fn().mockRejectedValue(new Error("replay fails"))
        const reconciler = new RemoteOtelProviderReconciler(service, async () => registration(), options({ probe, replay }))

        reconciler.reconcile(config("http://collector-a"))
        await vi.advanceTimersByTimeAsync(0)
        expect(replay).toHaveBeenCalledOnce()

        // Replay retries at 20ms, 40ms, 80ms (capped); probes stay at 100ms.
        await vi.advanceTimersByTimeAsync(100)
        expect(replay.mock.calls.length).toBeGreaterThan(1)
        expect(probe).toHaveBeenCalledTimes(2)
        expect(service.removeProvider).not.toHaveBeenCalled()
    })

    it("does not probe, replay, or construct a route while telemetry consent is disabled", async () => {
        const service = telemetry(() => false)
        const injected = options()
        const createProvider = vi.fn(async () => registration())
        const reconciler = new RemoteOtelProviderReconciler(service, createProvider, injected)

        reconciler.reconcile(config("http://collector-a"))
        await vi.advanceTimersByTimeAsync(1_000)

        expect(injected.probe).not.toHaveBeenCalled()
        expect(injected.replay).not.toHaveBeenCalled()
        expect(createProvider).not.toHaveBeenCalled()
        expect(vi.getTimerCount()).toBe(0)
    })

    it("aborts in-flight work and prevents replay or attachment after clear", async () => {
        const pending = deferred<void>()
        let observedSignal: AbortSignal | undefined
        const probe = vi.fn(async (_config: OpenTelemetryClientValidConfig, signal: AbortSignal) => {
            observedSignal = signal
            await pending.promise
        })
        const replay = vi.fn(async () => undefined)
        const service = telemetry()
        const createProvider = vi.fn(async () => registration())
        const reconciler = new RemoteOtelProviderReconciler(service, createProvider, options({ probe, replay }))

        reconciler.reconcile(config("http://collector-a"))
        await vi.advanceTimersByTimeAsync(0)
        expect(observedSignal?.aborted).toBe(false)

        reconciler.clear()
        expect(observedSignal?.aborted).toBe(true)
        pending.resolve(undefined)
        await flushMicrotasks()

        expect(replay).not.toHaveBeenCalled()
        expect(createProvider).not.toHaveBeenCalled()
        expect(service.addProvider).not.toHaveBeenCalled()
    })

    it("aborts an in-flight replay without detaching the live route", async () => {
        const service = telemetry()
        const hanging = deferred<void>()
        let replaySignal: AbortSignal | undefined
        const replay = vi.fn(async (_config: OpenTelemetryClientValidConfig, signal: AbortSignal) => {
            replaySignal = signal
            await hanging.promise
        })
        const reconciler = new RemoteOtelProviderReconciler(service, async () => registration(), options({ replay }))

        reconciler.reconcile(config("http://collector-a"))
        await vi.advanceTimersByTimeAsync(0)
        expect(service.addProvider).toHaveBeenCalledOnce()

        reconciler.reconcile(config("http://collector-b"))
        expect(replaySignal?.aborted).toBe(true)
        hanging.resolve(undefined)
        await flushMicrotasks()
        await vi.advanceTimersByTimeAsync(0)

        // The new generation keeps exactly one route and replays against its own config.
        expect(service.addProvider).toHaveBeenCalledTimes(2)
        expect(replay).toHaveBeenCalledTimes(2)
    })
})

describe("organization journal replay channel filter", () => {
    const line = (...channels: unknown[]) =>
        JSON.stringify({
            resourceLogs: [
                {
                    scopeLogs: [
                        {
                            logRecords: channels.map((channel) => ({
                                attributes: [{ key: "dline.channel", value: { stringValue: channel } }],
                            })),
                        },
                    ],
                },
            ],
        })

    it("replays only lines whose every record belongs to the usage channel the registration covers", () => {
        expect(organizationMayReceive(line("usage"))).toBe(true)
        expect(organizationMayReceive(line("usage", "usage"))).toBe(true)
        expect(organizationMayReceive(line("error"))).toBe(false)
        expect(organizationMayReceive(line("usage", "runtime"))).toBe(false)
        expect(organizationMayReceive(line(42))).toBe(false)
        expect(organizationMayReceive(JSON.stringify({ resourceLogs: [] }))).toBe(false)
        expect(organizationMayReceive("{partial")).toBe(false)
    })

    describe("BoundedJournalReplay", () => {
        let directory: string
        let cursorPath: string

        const usageLine = () =>
            JSON.stringify({
                resourceLogs: [
                    {
                        scopeLogs: [
                            {
                                logRecords: [
                                    {
                                        attributes: [{ key: "dline.channel", value: { stringValue: "usage" } }],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            })

        const runtimeLine = () =>
            JSON.stringify({
                resourceLogs: [
                    {
                        scopeLogs: [
                            {
                                logRecords: [
                                    {
                                        attributes: [{ key: "dline.channel", value: { stringValue: "runtime" } }],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            })

        function collector(status = 200): { fetchImpl: typeof fetch; bodies: string[] } {
            const bodies: string[] = []
            const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
                bodies.push(String(init?.body ?? ""))
                return new Response("", { status })
            }) as unknown as typeof fetch
            return { fetchImpl, bodies }
        }

        function replay(options: Record<string, unknown> = {}): BoundedJournalReplay {
            return new BoundedJournalReplay({ directory, cursorPath, ...options })
        }

        async function cursorState(): Promise<Record<string, number>> {
            const read = await readJsonWithBackup(cursorPath, (value) => value as Record<string, number>)
            return read.status === "primary" || read.status === "backup" ? read.value : {}
        }

        beforeEach(async () => {
            directory = await mkdtemp(join(tmpdir(), "dline-otel-replay-"))
            cursorPath = join(directory, "remote-replay-state.json")
        })

        afterEach(async () => {
            await rm(directory, { recursive: true, force: true })
        })

        it("replays usage lines only and keeps the persisted cursor numeric", async () => {
            await writeFile(join(directory, "usage-s1.jsonl"), `${usageLine()}\n${runtimeLine()}\n\n${usageLine()}\n`, "utf8")
            const { fetchImpl, bodies } = collector()

            await replay({ fetchImpl }).replay(config("http://collector"), new AbortController().signal)

            expect(bodies).toEqual([usageLine(), usageLine()])
            const cursor = await cursorState()
            expect(Object.values(cursor)).toEqual([4])
            for (const value of Object.values(cursor)) expect(typeof value).toBe("number")
        })

        it("sends nothing on a second cycle once the journal is drained", async () => {
            await writeFile(join(directory, "usage-s1.jsonl"), `${usageLine()}\n`, "utf8")
            const { fetchImpl, bodies } = collector()
            const subject = replay({ fetchImpl })

            await subject.replay(config("http://collector"), new AbortController().signal)
            await subject.replay(config("http://collector"), new AbortController().signal)

            expect(bodies).toHaveLength(1)
        })

        it("bounds each cycle to the record budget instead of the journal size", async () => {
            const lines = Array.from({ length: 40 }, () => usageLine()).join("\n")
            await writeFile(join(directory, "usage-s1.jsonl"), `${lines}\n`, "utf8")
            const { fetchImpl, bodies } = collector()
            const subject = replay({ fetchImpl })

            await subject.replay(config("http://collector"), new AbortController().signal)
            expect(bodies).toHaveLength(32)

            await subject.replay(config("http://collector"), new AbortController().signal)
            expect(bodies).toHaveLength(40)
        })

        it("bounds each cycle by bytes as well as records", async () => {
            const lines = Array.from({ length: 10 }, () => usageLine()).join("\n")
            await writeFile(join(directory, "usage-s1.jsonl"), `${lines}\n`, "utf8")
            const { fetchImpl, bodies } = collector()
            // The budget is above one record and far below the journal, so the cycle
            // stops on volume; the record bound alone would have taken all ten.
            const subject = replay({ fetchImpl, maxBytesPerCycle: 400 })

            await subject.replay(config("http://collector"), new AbortController().signal)
            const firstCycle = bodies.length
            expect(firstCycle).toBeGreaterThan(0)
            expect(firstCycle).toBeLessThan(10)

            await subject.replay(config("http://collector"), new AbortController().signal)
            expect(bodies.length).toBeGreaterThan(firstCycle)
        })

        it("makes progress even when the byte budget is smaller than one record", async () => {
            await writeFile(join(directory, "usage-s1.jsonl"), `${usageLine()}\n${usageLine()}\n`, "utf8")
            const { fetchImpl, bodies } = collector()
            // A budget that no record fits in must not stall the file: the partial line
            // carries over and both records are eventually delivered, in order.
            const subject = replay({ fetchImpl, maxBytesPerCycle: 8 })

            for (let cycle = 0; cycle < 64 && bodies.length < 2; cycle++) {
                await subject.replay(config("http://collector"), new AbortController().signal)
            }

            expect(bodies).toEqual([usageLine(), usageLine()])
            expect(Object.values(await cursorState())).toEqual([2])
        })

        it("reports a cursor write failure instead of silently succeeding", async () => {
            await writeFile(join(directory, "usage-s1.jsonl"), `${usageLine()}\n`, "utf8")
            const { fetchImpl, bodies } = collector()
            const failure = new Error("EACCES: the replay state directory is not writable")
            const cursorWriter = vi.fn(async () => {
                throw failure
            })
            const subject = replay({ fetchImpl, cursorWriter })

            await expect(subject.replay(config("http://collector"), new AbortController().signal)).rejects.toThrow(failure)
            expect(cursorWriter).toHaveBeenCalledOnce()
            expect(bodies).toHaveLength(1)
            // Nothing became durable, so the position stays where it was and the
            // same record is retried by the next cycle instead of being lost.
            expect(await cursorState()).toEqual({})
        })

        it("does not advance the cursor or send when the cycle was cancelled", async () => {
            await writeFile(join(directory, "usage-s1.jsonl"), `${usageLine()}\n`, "utf8")
            const { fetchImpl, bodies } = collector()
            const controller = new AbortController()
            controller.abort()

            await replay({ fetchImpl }).replay(config("http://collector"), controller.signal)

            expect(bodies).toHaveLength(0)
            expect(await cursorState()).toEqual({})
        })

        it("rejects when the collector answers with an error status", async () => {
            await writeFile(join(directory, "usage-s1.jsonl"), `${usageLine()}\n`, "utf8")
            const { fetchImpl } = collector(500)

            await expect(replay({ fetchImpl }).replay(config("http://collector"), new AbortController().signal)).rejects.toThrow(
                "HTTP 500",
            )
        })

        it("replays a rewritten journal from its beginning instead of the stale line number", async () => {
            const path = join(directory, "usage-s1.jsonl")
            await writeFile(path, `${Array.from({ length: 4 }, () => usageLine()).join("\n")}\n`, "utf8")
            const { fetchImpl, bodies } = collector()
            const subject = replay({ fetchImpl })

            await subject.replay(config("http://collector"), new AbortController().signal)
            expect(bodies).toHaveLength(4)

            await writeFile(path, `${usageLine()}\n`, "utf8")
            await subject.replay(config("http://collector"), new AbortController().signal)

            expect(bodies).toHaveLength(5)
            expect(Object.values(await cursorState())).toEqual([1])
        })

        /** A usage record carrying a marker, so two rotated records are tellable apart. */
        const markedLine = (marker: string) =>
            JSON.stringify({
                resourceLogs: [
                    {
                        scopeLogs: [
                            {
                                logRecords: [
                                    {
                                        attributes: [
                                            { key: "dline.channel", value: { stringValue: "usage" } },
                                            { key: "dline.marker", value: { stringValue: marker } },
                                        ],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            })

        /**
         * Rotates the real journal so the file on disk is a fresh replacement holding only
         * the newest record, which is exactly what the journal owner does above its budget.
         */
        async function rotateToOnly(writer: JsonlJournalWriter, marker: string): Promise<void> {
            writer.append("usage", JSON.parse(markedLine(marker)))
            await writer.flush()
        }

        it("replays the equal-sized replacement that a size rotation publishes", async () => {
            // Oracle: the real writer rotates by atomic replace and keeps the newest record, so
            // a replacement can be exactly as large as the file it replaced. A size-only guard
            // then reads the replacement as if it were the old file and silently skips it.
            const path = join(directory, "usage-s1.jsonl")
            const writer = new JsonlJournalWriter({ directory, sessionId: "s1", maxBytes: 200, flushIntervalMs: 0 })
            writer.append("usage", JSON.parse(markedLine("aaaa")))
            await writer.flush()
            const firstSize = (await stat(path)).size

            const { fetchImpl, bodies } = collector()
            const subject = replay({ fetchImpl })
            await subject.replay(config("http://collector"), new AbortController().signal)
            expect(bodies).toEqual([markedLine("aaaa")])
            expect(Object.values(await cursorState())).toEqual([1])

            await rotateToOnly(writer, "bbbb")
            await writer.dispose()

            expect((await stat(path)).size).toBe(firstSize)
            expect(writer.stats.truncated).toBeGreaterThan(0)
            expect(await readFile(path, "utf8")).toBe(`${markedLine("bbbb")}\n`)

            await subject.replay(config("http://collector"), new AbortController().signal)

            // The replacement is a different file, so replay restarts at its head.
            expect(bodies).toEqual([markedLine("aaaa"), markedLine("bbbb")])
            expect(Object.values(await cursorState())).toEqual([1])
        })

        it("replays the larger replacement that a size rotation publishes", async () => {
            // Same rotation, but the replacement is longer than the file it replaced: the old
            // byte offset lands inside the new record instead of at its end, so a size-only
            // guard drops the record as an unparsable fragment.
            const path = join(directory, "usage-s1.jsonl")
            const writer = new JsonlJournalWriter({ directory, sessionId: "s1", maxBytes: 200, flushIntervalMs: 0 })
            writer.append("usage", JSON.parse(markedLine("aaaa")))
            await writer.flush()
            const firstSize = (await stat(path)).size

            const { fetchImpl, bodies } = collector()
            const subject = replay({ fetchImpl })
            await subject.replay(config("http://collector"), new AbortController().signal)
            expect(bodies).toEqual([markedLine("aaaa")])

            await rotateToOnly(writer, "b".repeat(16))
            await writer.dispose()

            expect((await stat(path)).size).toBeGreaterThan(firstSize)
            await subject.replay(config("http://collector"), new AbortController().signal)

            expect(bodies).toEqual([markedLine("aaaa"), markedLine("b".repeat(16))])
            expect(Object.values(await cursorState())).toEqual([1])
        })

        it("delivers a legal record the journal owner keeps above its own file budget", async () => {
            // Oracle: the real writer keeps the newest line even when that single line is
            // larger than its 4 MiB budget, so such a record is legal, not overlong.
            const padding = "p".repeat(5 * 1024 * 1024 + 64 * 1024)
            const record = {
                resourceLogs: [
                    {
                        scopeLogs: [
                            {
                                logRecords: [
                                    {
                                        attributes: [
                                            { key: "dline.channel", value: { stringValue: "usage" } },
                                            { key: "dline.padding", value: { stringValue: padding } },
                                        ],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            }
            const writer = new JsonlJournalWriter({ directory, sessionId: "oversized", flushIntervalMs: 0 })
            writer.append("usage", record)
            await writer.flush()
            await writer.dispose()

            const path = join(directory, "usage-oversized.jsonl")
            const line = JSON.stringify(record)
            expect((await stat(path)).size).toBe(Buffer.byteLength(line) + 1)
            expect((await stat(path)).size).toBeGreaterThan(4 * 1024 * 1024)
            expect(writer.stats.truncated).toBe(0)

            const { fetchImpl, bodies } = collector()
            const subject = replay({ fetchImpl, maxBytesPerCycle: 64 * 1024 })
            for (let cycle = 0; cycle < 128 && bodies.length === 0; cycle++) {
                await subject.replay(config("http://collector"), new AbortController().signal)
            }

            // The oversized-but-legal record is delivered in full, not skipped or truncated.
            expect(bodies).toEqual([line])
            expect(Object.values(await cursorState())).toEqual([1])
        })

        it("uses a new cursor key when the endpoint changes", async () => {
            await writeFile(join(directory, "usage-s1.jsonl"), `${usageLine()}\n`, "utf8")
            const { fetchImpl, bodies } = collector()
            const subject = replay({ fetchImpl })

            await subject.replay(config("http://collector-a"), new AbortController().signal)
            await subject.replay(config("http://collector-b"), new AbortController().signal)
            await subject.replay(config("http://collector-b"), new AbortController().signal)

            expect(bodies).toHaveLength(2)
            expect(Object.keys(await cursorState())).toHaveLength(2)
        })

        it("resumes from the persisted line cursor after a restart", async () => {
            await writeFile(join(directory, "usage-s1.jsonl"), `${usageLine()}\n${usageLine()}\n`, "utf8")
            const first = collector()
            await replay({ fetchImpl: first.fetchImpl }).replay(config("http://collector"), new AbortController().signal)
            expect(first.bodies).toHaveLength(2)

            const second = collector()
            await replay({ fetchImpl: second.fetchImpl }).replay(config("http://collector"), new AbortController().signal)
            expect(second.bodies).toHaveLength(0)
        })

        it("advances a cold seek across cycles instead of rescanning the prefix", async () => {
            const lines = Array.from({ length: 60 }, () => usageLine())
            const path = join(directory, "usage-s1.jsonl")
            await writeFile(path, `${lines.join("\n")}\n`, "utf8")
            const first = collector()
            const priming = replay({ fetchImpl: first.fetchImpl })
            for (let cycle = 0; cycle < 8 && first.bodies.length < 60; cycle++) {
                await priming.replay(config("http://collector"), new AbortController().signal)
            }
            expect(first.bodies).toHaveLength(60)

            await writeFile(path, `${[...lines, usageLine()].join("\n")}\n`, "utf8")

            // The cycle budget is a fraction of the counted prefix, so a seek that
            // restarted from the file head every cycle could never reach the cursor.
            // Reaching the new record therefore proves the counted prefix is kept.
            const second = collector()
            const subject = replay({ fetchImpl: second.fetchImpl, maxBytesPerCycle: 1024 })
            for (let cycle = 0; cycle < 64; cycle++) {
                await subject.replay(config("http://collector"), new AbortController().signal)
            }

            expect(second.bodies).toEqual([usageLine()])
            expect(Object.values(await cursorState())).toEqual([61])
        })

        it("replays a legal long line that spans several cycles instead of dropping it", async () => {
            // One record well past the old 1 MiB warn-and-skip bound, still inside the
            // journal writer's own 4 MiB file bound, so it is a legal record.
            const longLine = JSON.stringify({
                resourceLogs: [
                    {
                        scopeLogs: [
                            {
                                logRecords: [
                                    {
                                        attributes: [
                                            { key: "dline.channel", value: { stringValue: "usage" } },
                                            { key: "dline.padding", value: { stringValue: "p".repeat(300 * 1024) } },
                                        ],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            })
            await writeFile(join(directory, "usage-s1.jsonl"), `${longLine}\n${usageLine()}\n`, "utf8")
            const { fetchImpl, bodies } = collector()
            const subject = replay({ fetchImpl, maxBytesPerCycle: 64 * 1024 })

            for (let cycle = 0; cycle < 16; cycle++) {
                await subject.replay(config("http://collector"), new AbortController().signal)
            }

            expect(bodies).toEqual([longLine, usageLine()])
            expect(Object.values(await cursorState())).toEqual([2])
        })

        it("bounds the physical bytes of one cycle without any over-read grace", async () => {
            const longLine = JSON.stringify({
                resourceLogs: [
                    {
                        scopeLogs: [
                            {
                                logRecords: [
                                    {
                                        attributes: [
                                            { key: "dline.channel", value: { stringValue: "usage" } },
                                            { key: "dline.padding", value: { stringValue: "p".repeat(300 * 1024) } },
                                        ],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            })
            await writeFile(join(directory, "usage-s1.jsonl"), `${longLine}\n${usageLine()}\n`, "utf8")
            const { fetchImpl, bodies } = collector()
            const budget = 32 * 1024
            const subject = replay({ fetchImpl, maxBytesPerCycle: budget })
            physicalReads.total = 0
            let cycles = 0
            for (let cycle = 0; cycle < 64 && bodies.length < 2; cycle++) {
                const before = physicalReads.total
                await subject.replay(config("http://collector"), new AbortController().signal)
                const cycleBytes = physicalReads.total - before
                cycles += 1
                // Every physical read is charged to the cycle, so no cycle may exceed the
                // budget: this counts real FileHandle reads, not nominal progress.
                expect(cycleBytes).toBeLessThanOrEqual(budget)
            }
            expect(cycles).toBeGreaterThan(1)

            // The 300 KiB line spans several cycles and is still delivered exactly once.
            expect(bodies).toEqual([longLine, usageLine()])
            expect(Object.values(await cursorState())).toEqual([2])
        })

        it("keeps the cursor unadvanced when a batch is only partially delivered", async () => {
            await writeFile(join(directory, "usage-s1.jsonl"), `${usageLine()}\n${usageLine()}\n${usageLine()}\n`, "utf8")
            const bodies: string[] = []
            const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
                bodies.push(String(init?.body ?? ""))
                return new Response("", { status: bodies.length === 1 ? 200 : 500 })
            }) as unknown as typeof fetch

            await expect(replay({ fetchImpl }).replay(config("http://collector"), new AbortController().signal)).rejects.toThrow(
                "HTTP 500",
            )

            // The first post succeeded, but a partly delivered batch publishes nothing:
            // the cursor stays at the head so the whole batch is retried.
            expect(bodies).toHaveLength(2)
            expect(await cursorState()).toEqual({})
        })

        /**
         * Cursor writer that holds the real atomic write at its publish fence, so a test can
         * retire the cycle after the send and before the document becomes visible.
         */
        function suspendedWriter(): {
            readonly cursorWriter: (path: string, cursor: Record<string, number>, signal?: AbortSignal) => Promise<void>
            readonly atFence: Promise<void>
            readonly release: () => void
        } {
            const atFence = deferred<void>()
            const gate = deferred<void>()
            const cursorWriter = async (path: string, cursor: Record<string, number>, signal?: AbortSignal) => {
                atFence.resolve(undefined)
                await gate.promise
                // Exactly the production writer: the signal is what keeps it unpublished.
                await writeJsonAtomic(path, cursor, { backup: true, signal })
            }
            return { cursorWriter, atFence: atFence.promise, release: () => gate.resolve(undefined) }
        }

        it("publishes nothing when the cycle is retired before its cursor commit", async () => {
            await writeFile(join(directory, "usage-s1.jsonl"), `${usageLine()}\n`, "utf8")
            const { fetchImpl, bodies } = collector()
            const gate = suspendedWriter()
            const subject = replay({ fetchImpl, cursorWriter: gate.cursorWriter })
            const controller = new AbortController()

            const cycle = subject.replay(config("http://collector"), controller.signal)
            await gate.atFence
            // The record was already accepted; only the commit is still outstanding.
            expect(bodies).toEqual([usageLine()])

            controller.abort()
            gate.release()
            await cycle

            // Retirement at the fence keeps the document unpublished, so the cursor is still
            // absent and the read position was not adopted.
            expect(await cursorState()).toEqual({})

            // The retired cycle lost nothing: the next cycle re-sends the same record.
            const retry = collector()
            await replay({ fetchImpl: retry.fetchImpl }).replay(config("http://collector"), new AbortController().signal)
            expect(retry.bodies).toEqual([usageLine()])
            expect(Object.values(await cursorState())).toEqual([1])
        })

        it("keeps the retired endpoint's cursor unwritten when the endpoint changes before the commit", async () => {
            await writeFile(join(directory, "usage-s1.jsonl"), `${usageLine()}\n`, "utf8")
            const { fetchImpl, bodies } = collector()
            const gate = suspendedWriter()
            const subject = replay({ fetchImpl, cursorWriter: gate.cursorWriter })
            const controller = new AbortController()

            const cycle = subject.replay(config("http://collector-a"), controller.signal)
            await gate.atFence
            expect(bodies).toEqual([usageLine()])

            // Endpoint change retires the old generation exactly like a clear.
            controller.abort()
            gate.release()
            await cycle
            expect(await cursorState()).toEqual({})

            // The new endpoint starts from the head and records only its own cursor key.
            await subject.replay(config("http://collector-b"), new AbortController().signal)
            expect(bodies).toEqual([usageLine(), usageLine()])
            // One key only: the retired endpoint committed nothing, and the next cycle
            // starts the new endpoint from the journal head.
            const keys = await cursorState()
            expect(Object.keys(keys)).toHaveLength(1)
            expect(Object.values(keys)).toEqual([1])
        })

        it("rejects a corrupt cursor document instead of replaying the journal again", async () => {
            await writeFile(join(directory, "usage-s1.jsonl"), `${usageLine()}\n`, "utf8")
            await writeFile(cursorPath, "[1,2,3]", "utf8")
            const { fetchImpl, bodies } = collector()

            await expect(replay({ fetchImpl }).replay(config("http://collector"), new AbortController().signal)).rejects.toThrow()

            // Only a genuinely missing cursor means "start at the head"; an unreadable
            // one must not be mistaken for it.
            expect(bodies).toHaveLength(0)
        })
    })
})

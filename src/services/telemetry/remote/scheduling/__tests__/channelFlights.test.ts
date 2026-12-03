import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ProductionSignalChannels } from "../../productionSignalChannels"
import { DlineOtelTransportError } from "../../transport/DlineOtelHttpClient"
import { ChannelFlights, collectChannelFailures, SignalChannelError, settleChannels } from "../channelFlights"

const START = 1_800_000_000_000
const HOUR = 60 * 60_000
const RESOURCE = { clientVersion: "0.11.1", platform: "win32" }
const accepted = (nextEligibleAt: number) => ({
    status: 200,
    json: { ok: true, disposition: "accepted", next_eligible_at: nextEligibleAt },
    retryAfter: null,
})

describe("ChannelFlights", () => {
    it("runs one flight per channel and joins a concurrent request for the same channel", async () => {
        const flights = new ChannelFlights()
        let runs = 0
        let release: () => void = () => undefined
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        const work = async () => {
            runs++
            await gate
            return "done"
        }

        const first = flights.run("metrics", work)
        const second = flights.run("metrics", work)
        expect(flights.isRunning("metrics")).toBe(true)
        expect(flights.isRunning("traces")).toBe(false)
        release()

        await expect(Promise.all([first, second])).resolves.toEqual(["done", "done"])
        expect(runs).toBe(1)
        expect(flights.isRunning("metrics")).toBe(false)
    })

    it("keeps one channel's synchronous throw and rejection out of a sibling flight", async () => {
        const flights = new ChannelFlights()
        const failing = flights.run("metrics", () => {
            throw new Error("claim exploded")
        })
        const healthy = flights.run("traces", async () => "sent")

        await expect(failing).rejects.toThrow("claim exploded")
        await expect(healthy).resolves.toBe("sent")
    })

    it("settles what is in flight without starting anything and never rejects", async () => {
        const flights = new ChannelFlights()
        let runs = 0
        const pending = flights.run("logs", async () => {
            runs++
            throw new Error("still failing")
        })
        await expect(pending).rejects.toThrow("still failing")

        await expect(flights.settle()).resolves.toBeUndefined()
        expect(runs).toBe(1)
    })
})

describe("collectChannelFailures / settleChannels", () => {
    it("names every channel that failed and lets the healthy ones finish", async () => {
        const done: string[] = []
        const failures = await collectChannelFailures([
            {
                channel: "logs",
                work: async () => {
                    throw new Error("append failed")
                },
            },
            {
                channel: "traces",
                work: async () => {
                    done.push("traces")
                },
            },
            {
                channel: "metrics",
                work: () => {
                    throw new Error("settle failed")
                },
            },
        ])

        expect(done).toEqual(["traces"])
        expect(failures.map(({ channel }) => channel)).toEqual(["logs", "metrics"])
    })

    it("reports the real failures instead of a synthetic success", async () => {
        await expect(
            settleChannels([
                { channel: "logs", work: async () => undefined },
                {
                    channel: "metrics",
                    work: async () => {
                        throw new Error("claim failed")
                    },
                },
            ]),
        ).rejects.toBeInstanceOf(SignalChannelError)

        await expect(settleChannels([{ channel: "logs", work: async () => undefined }])).resolves.toBeUndefined()
    })
})

/** One stream's answer: it may return at once, wait on a gate, or wait on the caller's abort. */
type Answer = (signal: AbortSignal) => Promise<void>

/** A sender whose two channels answer independently, so a wait or a failure of one is observable. */
function channels(root: string, answers: { readonly metrics: Answer; readonly traces: Answer }) {
    let now = START
    const sent: string[] = []
    const channels = new ProductionSignalChannels({
        remoteDir: path.join(root, "remote"),
        resource: RESOURCE,
        owner: "window-a",
        allowed: () => true,
        clock: () => now,
        tokens: {
            acquire: async () => ({
                status: "ready",
                token: { accessToken: "token", deviceId: "device", expiresAt: Number.MAX_SAFE_INTEGER, obtainedAt: 0 },
            }),
        },
        transport: {
            sendOtlp: async (stream, _delivery, signal) => {
                sent.push(stream)
                // Logs never reach this sender; the two production channels answer independently.
                const answer = stream === "logs" ? answers.traces : answers[stream]
                await answer(signal ?? new AbortController().signal)
                now += 1_000
                return accepted(now + HOUR)
            },
        },
    })
    return { channels, sent }
}

/** An answer that ends only when the caller aborts, like a service that never replies. */
function waitsForAbort(): Answer {
    return (signal) =>
        new Promise<void>((_resolve, reject) => {
            const fail = () => reject(new DlineOtelTransportError("aborted"))
            if (signal.aborted) fail()
            else signal.addEventListener("abort", fail, { once: true })
        })
}

describe("ProductionSignalChannels scheduling", () => {
    let root: string

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), "dline-signal-scheduling-"))
    })

    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true })
    })

    function recordSpan(signals: ProductionSignalChannels): void {
        signals.startSpan({ name: "tool.execution", attributes: { "tool.name": "read_file" } }).end()
    }

    async function queueSpan(signals: ProductionSignalChannels): Promise<void> {
        recordSpan(signals)
        await signals.flush()
    }

    async function queueMetricsWindow(signals: ProductionSignalChannels): Promise<void> {
        signals.sessionStarted()
        await signals.exportMetrics()
    }

    it("delivers the traces batch while the metrics send is still waiting", async () => {
        let releaseMetrics: () => void = () => undefined
        const metricsGate = new Promise<void>((resolve) => {
            releaseMetrics = resolve
        })
        const { channels: signals, sent } = channels(root, {
            metrics: async () => metricsGate,
            traces: async () => undefined,
        })
        await queueSpan(signals)
        await queueMetricsWindow(signals)
        const controller = new AbortController()

        const round = settleChannels([
            { channel: "metrics", work: () => signals.deliverMetrics(controller.signal) },
            { channel: "traces", work: () => signals.deliverTraces(controller.signal) },
        ])
        let settled = false
        // Joins the traces flight of that round and returns once the batch was sent.
        await signals.deliverTraces(controller.signal)
        void round.finally(() => {
            settled = true
        })
        // The metrics send still waits, so the round cannot settle while the traces batch is out.
        expect(sent).toContain("traces")
        expect(settled).toBe(false)

        releaseMetrics()
        await round
        expect(settled).toBe(true)
        // The channels are independent flights; each batch is sent exactly once.
        expect([...sent].sort()).toEqual(["metrics", "traces"])
    })

    it("names a failing metrics channel and still sends the traces batch", async () => {
        const { channels: signals, sent } = channels(root, {
            metrics: async () => undefined,
            traces: async () => undefined,
        })
        await queueSpan(signals)
        // A regular file where the metrics queue belongs makes that channel fail on its own.
        await fs.mkdir(path.join(root, "remote"), { recursive: true })
        await fs.writeFile(path.join(root, "remote", "metrics"), "not a directory", "utf8")
        const controller = new AbortController()

        await expect(
            settleChannels([
                { channel: "metrics", work: () => signals.deliverMetrics(controller.signal) },
                { channel: "traces", work: () => signals.deliverTraces(controller.signal) },
            ]),
        ).rejects.toThrow(/metrics/u)
        expect(sent).toEqual(["traces"])
    })

    it("joins a re-entrant delivery instead of sending the same batch twice", async () => {
        let release: () => void = () => undefined
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        const { channels: signals, sent } = channels(root, {
            metrics: async () => gate,
            traces: async () => undefined,
        })
        await queueMetricsWindow(signals)

        const controller = new AbortController()
        const first = signals.deliverMetrics(controller.signal)
        const second = signals.deliverMetrics(controller.signal)
        release()
        await Promise.all([first, second])

        expect(sent).toEqual(["metrics"])
    })

    it("bounds a stop by the abort, not by a send that never answers", async () => {
        const { channels: signals } = channels(root, {
            metrics: waitsForAbort(),
            traces: async () => undefined,
        })
        await queueSpan(signals)
        await queueMetricsWindow(signals)
        const controller = new AbortController()

        const round = settleChannels([
            { channel: "metrics", work: () => signals.deliverMetrics(controller.signal) },
            { channel: "traces", work: () => signals.deliverTraces(controller.signal) },
        ])
        await signals.deliverTraces(controller.signal)

        // Abort first, then drain: the waiting send ends as a cancelled attempt.
        controller.abort("stop")
        await expect(round).resolves.toBeUndefined()
        await expect(signals.drain()).resolves.toBeUndefined()
    })

    it("closes the open metrics window without waiting for a delivery round", async () => {
        const { channels: signals } = channels(root, {
            metrics: async () => undefined,
            traces: async () => undefined,
        })
        await queueMetricsWindow(signals)

        const stored = JSON.parse(await fs.readFile(path.join(root, "remote", "metrics", "outbox.json"), "utf8"))
        expect(stored.items).toHaveLength(1)
        // A pending window keeps the queue at one, so an export never adds a second delta.
        await queueMetricsWindow(signals)
        const again = JSON.parse(await fs.readFile(path.join(root, "remote", "metrics", "outbox.json"), "utf8"))
        expect(again.items).toHaveLength(1)
    })

    it("reports a failing traces flush by name and keeps what it could not queue", async () => {
        const { channels: signals } = channels(root, {
            metrics: async () => undefined,
            traces: async () => undefined,
        })
        recordSpan(signals)
        await fs.mkdir(path.join(root, "remote"), { recursive: true })
        await fs.writeFile(path.join(root, "remote", "traces"), "not a directory", "utf8")

        await expect(signals.flush()).rejects.toThrow(/traces/u)
    })
})

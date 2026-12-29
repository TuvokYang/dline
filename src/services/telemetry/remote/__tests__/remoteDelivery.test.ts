import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { mockFetchForTesting } from "@shared/net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DeviceCredentialRepository } from "@/core/storage/telemetry-remote/DeviceCredentialRepository"
import { DiagnosticOutboxRepository } from "@/core/storage/telemetry-remote/DiagnosticOutboxRepository"
import { resolveOtelStorageLayout } from "@/core/storage/telemetry-remote/OtelStorageLayout"
import { RemotePolicyRepository } from "@/core/storage/telemetry-remote/RemotePolicyRepository"
import { UsageAttemptFinalizationStore } from "@/core/storage/telemetry-remote/UsageAttemptFinalizationStore"
import { UsageObservationSpool } from "@/core/storage/telemetry-remote/UsageObservationSpool"
import { UsageOutboxRepository } from "@/core/storage/telemetry-remote/UsageOutboxRepository"
import { createDeviceTokenBroker } from "../auth/exchangeRuntime"
import { usageReplayBudget } from "../contracts/pacing"
import type { UsageBodyWire } from "../contracts/usageBody"
import { effectiveUsageLimits } from "../contracts/usageBodySchema"
import { DiagnosticDeliveryWorker } from "../diagnostics/DiagnosticDeliveryWorker"
import { encodeDiagnosticLogs } from "../diagnostics/diagnosticRecord"
import { ProductionSignalChannels } from "../productionSignalChannels"
import { DlineOtelHttpClient } from "../transport/DlineOtelHttpClient"
import { RemoteUsageCoordinator } from "../usage/RemoteUsageCoordinator"
import { UsageDeliveryWorker } from "../usage/UsageDeliveryWorker"

// A real expansion of the schema 5 grant, independent of the client's packing budget.
const grant = {
    schema_version: 5,
    contract_version: 1,
    max_body_bytes: 131_072,
    max_buckets: 16,
    max_facts: 64,
    max_tool_rows: 768,
    max_write_rows: 512,
    event_window_ms: 600_000,
    duration_bucket_threshold_ms: 60_000,
    default_interval_ms: 300_000,
    new_batch_jitter_max_ms: 150_000,
    max_request_replay_age_ms: 604_800_000,
}
const small = { ...grant, max_body_bytes: 65_536, max_buckets: 8, max_facts: 32, max_tool_rows: 384, max_write_rows: 486 }
const version = "0.16.0"
const deviceId = "dev_0123456789abcdef0123456789abcdef"

class Collector {
    readonly exchanges: { platform: string; requested_profile: string; device_secret: string }[] = []
    readonly deliveries: { path: string; id: string | null; body: string; bearer: string | null }[] = []
    readonly statuses: number[] = []
    enrollmentStatus = 200

    constructor(readonly contract = grant) {}

    readonly fetch: typeof globalThis.fetch = async (url, init) => {
        const request = new Request(url, init)
        const route = new URL(request.url).pathname
        const id = request.headers.get("x-dline-request-id")
        if (route === "/auth/device/grant") {
            const exchange = JSON.parse(await request.text())
            this.exchanges.push(exchange)
            if (this.enrollmentStatus === 429) return Response.json({ retry_after_ms: 60_000 }, { status: 429 })
            if (this.enrollmentStatus === 403) return Response.json({ error: { code: "device_revoked" } }, { status: 403 })
            const profile = exchange.requested_profile
            return Response.json({
                ok: true,
                request_id: id,
                device_id: deviceId,
                access_token: String(this.exchanges.length).padStart(43, "a"),
                profile,
                scopes: profile === "usage" ? ["usage"] : ["usage", "runtime", "error"],
                expires_at: Date.now() + 86_400_000,
                rate_limits: { request_capacity: 100_000, daily_requests: 10_000_000 },
                usage_contract: this.contract,
            })
        }
        this.deliveries.push({ path: route, id, body: await request.text(), bearer: request.headers.get("authorization") })
        const status = this.statuses.shift() ?? 200
        if (status === 503) return Response.json({ retry_after_ms: 120_000 }, { status })
        if (status !== 200) return Response.json({ ok: false }, { status })
        return Response.json({ ok: true, disposition: "accepted", request_id: id, next_eligible_at: Date.now() + 300_000 })
    }
}

function openClient(root: string, platform: string, clock: () => number) {
    const layout = resolveOtelStorageLayout(root)
    const credentials = new DeviceCredentialRepository(layout, { clock })
    const transport = new DlineOtelHttpClient({ clientVersion: version, endpoint: "http://127.0.0.1:1" })
    const ownerId = randomUUID()
    const tokens = createDeviceTokenBroker({ layout, credentials, transport, clientVersion: version, platform, ownerId, clock })
    const outbox = new UsageOutboxRepository(layout, { clock })
    const spool = new UsageObservationSpool(layout, ownerId)
    const worker = new UsageDeliveryWorker({
        ownerId,
        tokens,
        transport,
        outbox,
        spool,
        clock,
        client: { version, platform, channel: "stable", is_dev: false },
        readAttemptGrant: async () => {
            const active = await credentials.readActiveDeviceGrant(clock(), "usage")
            return active ? { contract: active.usageContract } : undefined
        },
    })
    return { layout, credentials, tokens, transport, worker, outbox, spool, ownerId }
}

async function observe(spool: UsageObservationSpool, now: number, model: number) {
    const id = randomUUID()
    await spool.appendAttempt({
        id,
        revision: 1,
        receivedAt: now,
        localSessionId: "test-session",
        observation: {
            attemptObservationId: id,
            logicalRequestId: `logical-${id}`,
            identity: { role: "task", provider: "openai", modelId: `catalog:model-${model}`, thinking: 2048 },
            policyGeneration: 1,
            admittedAt: Math.floor(now / 600_000) * 600_000 - 600_000 + model,
            durationMs: 100,
            outcome: "completed",
            tokens: { input: 12, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
            tokenUsageReported: true,
            ttftMs: 20,
            generationMs: 80,
            generationOutputTokens: 5,
            logicalExecution: {
                logicalRequests: { completed: 1, failed: 0, cancelled: 0, aborted: 0 },
                turnDurationMs: { count: 1, sum: 110, min: 110, max: 110 },
                taskAttempts: { count: 1, sum: 1, min: 1, max: 1 },
                tools: {
                    completed: 2,
                    failed: 0,
                    cancelled: 0,
                    by_name: {
                        read_file: { completed: 1, failed: 0, cancelled: 0 },
                        search_files: { completed: 1, failed: 0, cancelled: 0 },
                    },
                },
            },
        },
    })
}

describe("remote delivery with a durable device identity", () => {
    let root: string
    let now: number
    const clock = () => now

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), "dline-delivery-"))
        now = Date.now() + 60_000
    })

    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true })
    })

    it.each(["win32", "linux"])("enrolls both profiles and delivers Usage and all OTLP signals on %s", async (platform) => {
        const collector = new Collector()
        const { layout, worker, spool, tokens, transport, ownerId } = openClient(root, platform, clock)
        await mockFetchForTesting(collector.fetch, async () => {
            expect(await worker.runCycle(1)).toMatchObject({ kind: "idle" })
            for (let i = 0; i < 64; i++) await observe(spool, now, i)
            await observe(spool, now, 0)
            await spool.sealActiveAttempts(now)
            now += 10_000
            expect(await worker.runCycle(1)).toMatchObject({ kind: "delivered" })
            const size = Buffer.byteLength(collector.deliveries[0].body)
            expect(size).toBeGreaterThan(65_536)
            expect(size).toBeLessThanOrEqual(grant.max_body_bytes)
            const body: UsageBodyWire = JSON.parse(collector.deliveries[0].body)
            expect(body.client).toMatchObject({ platform, channel: "stable" })
            expect(body.buckets[0].facts).toHaveLength(64)
            expect(body.buckets[0].facts.reduce((n, fact) => n + fact.requests.completed, 0)).toBe(65)
            const resource = { clientVersion: version, platform }
            const logs = new DiagnosticOutboxRepository(path.join(layout.remoteDir, "diagnostics", "outbox.json"), {
                quarantineDir: layout.remoteQuarantineDir,
                encode: (records, dropped) => encodeDiagnosticLogs(records, resource, dropped),
            })
            await logs.append(
                [
                    {
                        name: "dline.error",
                        channel: "error",
                        severity: "error",
                        firstSeenMs: now,
                        lastSeenMs: now,
                        occurrences: 1,
                        attributes: {},
                    },
                ],
                now,
            )
            await new DiagnosticDeliveryWorker({
                outbox: logs,
                tokens,
                owner: ownerId,
                clock,
                send: (delivery) => transport.sendLogs(delivery),
            }).deliverOnce()
            const signals = new ProductionSignalChannels({
                remoteDir: layout.remoteDir,
                resource,
                tokens,
                transport,
                owner: ownerId,
                allowed: () => true,
                clock,
            })
            signals.sessionStarted()
            signals.startSpan({ name: "task.turn" }).end("success", now + 100)
            now += 60_000
            await signals.flush()
            await signals.exportMetrics()
            const { signal } = new AbortController()
            await signals.deliverMetrics(signal)
            await signals.deliverTraces(signal)
            expect(collector.deliveries.map((item) => item.path)).toEqual(["/usage", "/v1/logs", "/v1/metrics", "/v1/traces"])
            expect(collector.exchanges.map((item) => [item.platform, item.requested_profile])).toEqual([
                [platform, "usage"],
                [platform, "production"],
            ])
            expect(new Set(collector.exchanges.map((item) => item.device_secret)).size).toBe(1)
            const reopened = openClient(root, platform, clock)
            for (const profile of ["usage", "production"] as const) {
                expect(await reopened.credentials.readActiveDeviceGrant(now, profile)).toMatchObject({
                    deviceId,
                    profile,
                    usageContract: { maxBodyBytes: 131_072, maxFacts: 64, maxWriteRows: 512 },
                })
            }
        })
    })

    it("accepts wider grants without raising local packing or replay budgets", async () => {
        const collector = new Collector({
            ...grant,
            max_body_bytes: 100_000_000,
            max_buckets: 100_000,
            max_facts: 200_000,
            max_tool_rows: 300_000,
            max_write_rows: 400_000,
            max_request_replay_age_ms: 30 * 86_400_000,
        })
        const { tokens } = openClient(root, "linux", clock)
        await mockFetchForTesting(collector.fetch, async () => {
            expect(await tokens.acquire("usage")).toMatchObject({ status: "ready" })
        })
        const reopened = openClient(root, "linux", clock)
        const active = await reopened.credentials.readActiveDeviceGrant(now)
        if (!active) throw new Error("Missing durable grant")
        expect(effectiveUsageLimits(active.usageContract)).toEqual({
            maxBodyBytes: 2_097_152,
            maxBuckets: 4096,
            maxFacts: 8192,
            maxToolRows: 32_768,
            maxWriteRows: 65_536,
        })
        expect(usageReplayBudget(active.usageContract.maxRequestReplayAgeMs).maxAgeMs).toBe(7 * 86_400_000)
    })

    it("only renews the queue's grant while usage reporting is allowed", async () => {
        const collector = new Collector()
        const { layout, credentials, spool, worker, outbox, ownerId } = openClient(root, "linux", clock)
        const callbacks: (() => void)[] = []
        let enabled = false
        const coordinator = new RemoteUsageCoordinator({
            policy: new RemotePolicyRepository(layout, { clock }),
            finalization: new UsageAttemptFinalizationStore(layout, ownerId, { clock }),
            credentials,
            spool,
            worker,
            outbox,
            clock,
            readPolicyInputs: async () => ({
                usageConsent: enabled ? "enabled" : "disabled",
                organizationDisabled: false,
                hostTelemetryLevel: "all",
            }),
            scheduler: {
                schedule(callback) {
                    callbacks.push(callback)
                    return () => callbacks.pop()
                },
            },
        })
        await outbox.activateAttempts(1)
        await mockFetchForTesting(collector.fetch, async () => {
            try {
                await coordinator.start()
                callbacks[0]()
                await vi.waitFor(() => expect(callbacks).toHaveLength(2))
                expect(collector.exchanges).toHaveLength(0)
                enabled = true
                callbacks[1]()
                await vi.waitFor(() => expect(callbacks).toHaveLength(3))
                expect(await credentials.readActiveDeviceGrant(now)).toMatchObject({ deviceId })
                enabled = false
                await coordinator.refresh()
                callbacks[2]()
                await vi.waitFor(() => expect(callbacks).toHaveLength(4))
                expect(collector.exchanges).toHaveLength(1)
                expect(await credentials.readActiveDeviceGrant(now)).toBeNull()
            } finally {
                await coordinator.dispose()
            }
        })
    })

    it("keeps the pending shard during renewal backoff and honors a smaller grant on recovery", async () => {
        const collector = new Collector({ ...grant, max_facts: 1 })
        const { worker, spool, outbox } = openClient(root, "linux", clock)
        await outbox.activateAttempts(1)
        await observe(spool, now, 0)
        await observe(spool, now, 1)
        await spool.sealActiveAttempts(now)
        now += 10_000
        await mockFetchForTesting(collector.fetch, async () => {
            collector.enrollmentStatus = 429
            expect(await worker.runCycle(1)).toMatchObject({ kind: "waiting", reason: "enrollment_backoff" })
            collector.enrollmentStatus = 200
            expect(await worker.runCycle(1)).toMatchObject({ kind: "waiting", retryAt: now + 60_000 })
            expect(collector.exchanges).toHaveLength(1)
            expect(collector.deliveries).toHaveLength(0)
            now += 60_001
            expect(await worker.runCycle(1)).toMatchObject({ kind: "delivered" })
            now += 600_000
            expect(await worker.runCycle(1)).toMatchObject({ kind: "delivered" })
            const batches: UsageBodyWire[] = collector.deliveries.map((entry) => JSON.parse(entry.body))
            expect(batches.map((batch) => batch.buckets.flatMap((bucket) => bucket.facts.map((fact) => fact.model_id)))).toEqual([
                ["catalog:model-0"],
                ["catalog:model-1"],
            ])
        })
    })

    it("does not replace a revoked device to recover an expired grant", async () => {
        const collector = new Collector()
        const { worker, credentials } = openClient(root, "linux", clock)
        await mockFetchForTesting(collector.fetch, async () => {
            await worker.runCycle(1)
            const issued = await credentials.readActiveDeviceGrant(now)
            if (!issued) throw new Error("Missing initial grant")
            now = issued.expiresAt + 1
            collector.enrollmentStatus = 403
            expect(await worker.runCycle(1)).toEqual({ kind: "stopped", scope: "all", code: "device_revoked" })
            expect(collector.exchanges).toHaveLength(2)
            expect(collector.exchanges[1].device_secret).toEqual(collector.exchanges[0].device_secret)
            expect(collector.deliveries).toHaveLength(0)
        })
    })

    it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects a malformed capacity (%s)", async (maxFacts) => {
        const collector = new Collector({ ...grant, max_facts: maxFacts })
        const { tokens, credentials } = openClient(root, "win32", clock)
        const result = await mockFetchForTesting(collector.fetch, () => tokens.acquire("usage"))
        expect(result).toMatchObject({ status: "stopped", code: "malformed_grant" })
        expect(await credentials.readActiveDeviceGrant(now)).toBeNull()
    })

    it("renews a missing grant after restart and replays the same pending bytes after a 401", async () => {
        const collector = new Collector(small)
        collector.statuses.push(503, 401, 200)
        await mockFetchForTesting(collector.fetch, async () => {
            const first = openClient(root, "win32", clock)
            await observe(first.spool, now, 0)
            await first.spool.sealActiveAttempts(now)
            now += 10_000
            expect(await first.worker.runCycle(1)).toMatchObject({ kind: "retrying" })
            await first.worker.release()
            await first.credentials.clearTokens(["usage"])
            now += 119_999
            const next = openClient(root, "win32", clock)
            expect(await next.worker.runCycle(1)).toMatchObject({ kind: "idle" })
            expect(await next.credentials.readActiveDeviceGrant(now)).toMatchObject({ deviceId })
            expect(collector.deliveries).toHaveLength(1)
            now += 1
            expect(await next.worker.runCycle(1)).toMatchObject({ kind: "delivered" })
            const sends = collector.deliveries
            expect(sends).toHaveLength(3)
            expect(sends[0].id).toBeTruthy()
            expect(new Set(sends.map((entry) => entry.id)).size).toBe(1)
            expect(new Set(sends.map((entry) => entry.body)).size).toBe(1)
            expect(new Set(sends.map((entry) => entry.bearer)).size).toBe(3)
            expect(new Set(collector.exchanges.map((item) => item.device_secret)).size).toBe(1)
            expect((await next.outbox.readAttempts())?.buckets.sealed).toEqual([])
        })
    })
})

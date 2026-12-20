import fs from "node:fs/promises"
import path from "node:path"
import type { Controller } from "@core/controller"
import { getTaskRateMetrics } from "@core/controller/task/getTaskRateMetrics"
import { selectTaskRateMetricsQuery } from "@core/controller/task/TaskRateMetricsSource"
import { createInitialTaskState } from "@core/task/kernel"
import type { UiMessage } from "@shared/ExtensionMessage"
import { GetTaskRateMetricsRequest, TaskRateMetricsResolution } from "@shared/proto/dline/task"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { TaskApiRequestRoundRepository } from "./api-request-round-repository"
import type { ApiRequestRoundRecord } from "./api-request-round-types"
import { TaskPerformanceOwner } from "./TaskPerformanceOwner"

function round(roundId: string, revision: number, completedAtMs: number): ApiRequestRoundRecord {
    return {
        schemaVersion: 1,
        taskId: "task-a",
        roundId,
        revision,
        logicalRequestId: "request-a",
        apiIndex: 7,
        taskAttempt: 0,
        providerAttempt: Number(roundId.at(-1) ?? 0),
        startedAtMs: completedAtMs - 2_000,
        completedAtMs,
        providerDurationMs: 2_000,
        status: "completed",
        cacheUsageReported: revision > 0,
        usageQuality: revision > 0 ? "exact" : "none",
        ...(revision > 0 ? { inputTokens: 100, outputTokens: 20, cacheWriteTokens: 10, cacheReadTokens: 30 } : {}),
    }
}

describe("TaskApiRequestRoundRepository", () => {
    let root: string
    const repositories: TaskApiRequestRoundRepository[] = []

    beforeEach(async () => {
        await fs.mkdir(path.join(process.cwd(), "tmp"), { recursive: true })
        root = await fs.mkdtemp(path.join(process.cwd(), "tmp", "api-request-rounds-"))
    })

    afterEach(async () => {
        await Promise.allSettled(repositories.splice(0).map((repository) => repository.close()))
        await fs.rm(root, { recursive: true, force: true })
    })

    it("restores canonical revisions and bounded recent/range results", async () => {
        const location = path.join(root, "task.db")
        const repository = new TaskApiRequestRoundRepository({ taskId: "task-a", location })
        repositories.push(repository)
        await repository.append([round("task-a:request-a:provider:0", 0, 3_000), round("task-a:request-a:provider:0", 1, 3_000)])
        await repository.append([round("task-a:request-a:provider:1", 0, 4_000), round("task-a:request-a:provider:2", 0, 5_000)])

        await expect(repository.readRecent(2)).resolves.toEqual([
            expect.objectContaining({ roundId: "task-a:request-a:provider:1", revision: 0 }),
            expect.objectContaining({ roundId: "task-a:request-a:provider:2", revision: 0 }),
        ])
        await expect(repository.readRange({ startMs: 2_500, endMs: 4_500, maxPoints: 10 })).resolves.toEqual([
            expect.objectContaining({ roundId: "task-a:request-a:provider:0", revision: 1 }),
            expect.objectContaining({ roundId: "task-a:request-a:provider:1", revision: 0 }),
        ])

        await repository.close()
        const reopened = new TaskApiRequestRoundRepository({ taskId: "task-a", location })
        repositories.push(reopened)
        await expect(reopened.readRecent(60)).resolves.toHaveLength(3)
    })

    it("attributes measured attempts to the result that started them, before and after a read-only reopen", async () => {
        const taskId = "task-a"
        const location = path.join(root, "interval.db")
        const repository = new TaskApiRequestRoundRepository({ taskId, location })
        repositories.push(repository)
        function send(id: string, start: number, end: number, outputTokens: number, attempt = 0) {
            return {
                ...round(`${taskId}:${id}:provider:${attempt}`, 1, end),
                logicalRequestId: id,
                startedAtMs: start,
                providerDurationMs: end - start,
                outputTokens,
                taskAttempt: attempt,
            }
        }
        const last = send("task:last", 39000, 42000, 70)
        await repository.append([
            send("task:previous", 4000, 6000, 999),
            { ...send("task:first", 7000, 7500, 10), status: "failed" },
            send("task:first", 8000, 8500, 20, 1),
            send("subagent:extra", 9000, 10000, 300),
            send("compaction:extra", 12000, 14000, 200),
            { ...last, revision: 0, usageQuality: "none", outputTokens: undefined, inputTokens: undefined },
            last,
            send("task:next", 43000, 45000, 900),
            { ...send("task:missing", 46000, 47000, 42), providerDurationMs: 0 },
        ])
        await repository.close()
        for (const readOnly of [false, true]) {
            const opening = { taskId, taskInstanceId: readOnly ? "history" : "active" }
            const owner = await TaskPerformanceOwner.open({
                taskId,
                location,
                readOnly,
                legacyMessages: () => [],
                readState: () => createInitialTaskState(taskId),
            })
            const queryRateMetrics = owner.query.bind(owner)
            const controller = {
                currentOpening: () => opening,
                resolveTaskRateMetricsQuery: () =>
                    selectTaskRateMetricsQuery(
                        taskId,
                        readOnly ? undefined : { taskId, owners: { queryRateMetrics } },
                        readOnly ? { taskId, queryRateMetrics } : undefined,
                    ),
            } as unknown as Controller
            const query = (
                startMs: number,
                endMs: number,
                resolution = TaskRateMetricsResolution.TASK_RATE_METRICS_RESOLUTION_RESULT,
            ) => getTaskRateMetrics(controller, GetTaskRateMetricsRequest.create({ ...opening, startMs, endMs, resolution }))
            try {
                const chart = await query(5001, 40001, TaskRateMetricsResolution.TASK_RATE_METRICS_RESOLUTION_DAY)
                expect(chart.points[0].outputTokens).toBe(1529)
                const card = await query(5001, 40001)
                expect(card.points).toMatchObject([
                    { outputTokens: 100, providerDurationMs: 4000, providerRoundCount: 3, requestCount: 2 },
                ])
                expect(card.degraded || card.truncated).toBe(false)
                expect((await query(40001, 45001)).points).toMatchObject([{ outputTokens: 900, providerDurationMs: 2000 }])
                expect((await query(45001, 48001)).points).toEqual([])
            } finally {
                await owner.release()
            }
        }
    })

    it("imports legacy rounds once while keeping aggregate-only facts out of history and RPM", async () => {
        const location = path.join(root, "legacy.db")
        const messages: UiMessage[] = [
            {
                ts: 1_000,
                type: "say",
                say: "api_req_started",
                text: JSON.stringify({
                    tokensIn: 100,
                    tokensOut: 20,
                    cacheWrites: 10,
                    cacheReads: 30,
                    cost: 0.1,
                    currency: "USD",
                }),
            },
            {
                ts: 2_000,
                type: "say",
                say: "deleted_api_reqs",
                text: JSON.stringify({ tokensIn: 50, tokensOut: 5, cost: 0.01, currency: "USD" }),
            },
        ]
        const source = { getAll: () => messages }
        const repository = new TaskApiRequestRoundRepository({
            taskId: "task-a",
            location,
            legacySource: source,
            clock: () => 5_000,
        })
        repositories.push(repository)

        await expect(repository.readRecent(60)).resolves.toEqual([])
        const legacyHistory = await repository.readRecentHistory(60)
        expect(legacyHistory).toEqual([
            expect.objectContaining({
                roundId: "task-a:legacy-ui:1000:provider:0",
                usageQuality: "legacy",
                inputTokens: 100,
                cacheReadTokens: 30,
            }),
        ])
        expect(legacyHistory[0]).not.toHaveProperty("providerDurationMs")
        await expect(repository.readCumulativeUsage()).resolves.toEqual({
            degraded: false,
            inputTokens: 150,
            outputTokens: 25,
            cacheWriteTokens: 10,
            cacheReadTokens: 30,
            cacheNumerator: 30,
            cacheDenominator: 140,
            totalCost: 0.11,
            currency: "USD",
        })

        await repository.close()
        messages.push({
            ts: 3_000,
            type: "say",
            say: "api_req_started",
            text: JSON.stringify({ tokensIn: 900, tokensOut: 90 }),
        })
        const reopened = new TaskApiRequestRoundRepository({
            taskId: "task-a",
            location,
            legacySource: source,
            clock: () => 6_000,
        })
        repositories.push(reopened)
        await expect(reopened.readRecentHistory(60)).resolves.toHaveLength(1)
        await expect(reopened.readCumulativeUsage()).resolves.toMatchObject({ inputTokens: 150, outputTokens: 25 })
    })

    it("keeps exact round writes available when legacy import fails", async () => {
        const repository = new TaskApiRequestRoundRepository({
            taskId: "task-a",
            location: path.join(root, "legacy-failure.db"),
            legacySource: {
                getAll: () => {
                    throw new Error("legacy source unavailable")
                },
            },
        })
        repositories.push(repository)

        await repository.append([round("task-a:request-a:provider:0", 0, 3_000)])

        await expect(repository.readRecent(60)).resolves.toEqual([
            expect.objectContaining({ roundId: "task-a:request-a:provider:0" }),
        ])
        expect(repository.isDegraded()).toBe(true)
    })

    it("recovers the exact write queue after one failed durable insert", async () => {
        const repository = new TaskApiRequestRoundRepository({ taskId: "task-a", location: path.join(root, "write-failure.db") })
        repositories.push(repository)
        const first = round("task-a:request-a:provider:0", 0, 3_000)
        await repository.append([first])

        await expect(repository.append([first])).rejects.toThrow("UnifyStore conflict")
        await repository.append([round("task-a:request-a:provider:1", 0, 4_000)])

        await expect(repository.readRecent(60)).resolves.toHaveLength(2)
    })

    it("reads a complete canonical range snapshot through bounded keyset pages", async () => {
        const repository = new TaskApiRequestRoundRepository({ taskId: "task-a", location: path.join(root, "paged.db") })
        repositories.push(repository)
        const rounds = Array.from({ length: 620 }, (_, index) =>
            round(`task-a:request-a:provider:${index.toString().padStart(4, "0")}`, 0, 10_000),
        )
        await repository.append([...rounds, round("task-a:request-a:provider:0619", 1, 10_000)])

        const snapshot = await repository.readRangeSnapshot({ startMs: 0, endMs: 20_000, pageSize: 128 })

        expect(snapshot).toHaveLength(620)
        expect(new Set(snapshot.map(({ roundId }) => roundId)).size).toBe(620)
        expect(snapshot.find(({ roundId }) => roundId.endsWith(":0619"))?.revision).toBe(1)
    })

    it("answers a window wider than the page size from one query", async () => {
        const repository = new TaskApiRequestRoundRepository({ taskId: "task-a", location: path.join(root, "one-query.db") })
        repositories.push(repository)
        const rounds = Array.from({ length: 2_048 }, (_, index) => {
            const completedAtMs = 10_000 + index
            const roundId = `task-a:request-a:provider:${index.toString().padStart(5, "0")}`
            return [round(roundId, 0, completedAtMs), round(roundId, 1, completedAtMs)]
        }).flat()
        await repository.append(rounds)

        const snapshot = await repository.readRangeSnapshot({ startMs: 0, endMs: 20_000, pageSize: 128 })

        expect(snapshot).toHaveLength(2_048)
        expect(snapshot.every(({ revision }) => revision === 1)).toBe(true)
    })

    it("keeps every round's latest revision beyond one page of rows", async () => {
        const repository = new TaskApiRequestRoundRepository({ taskId: "task-a", location: path.join(root, "latest.db") })
        repositories.push(repository)
        const rounds = Array.from({ length: 1_500 }, (_, index) => {
            const completedAtMs = 10_000 + index
            const roundId = `task-a:request-a:provider:${index.toString().padStart(5, "0")}`
            return [round(roundId, 0, completedAtMs), round(roundId, 1, completedAtMs), round(roundId, 2, completedAtMs)]
        }).flat()
        await repository.append(rounds)

        const snapshot = await repository.readRangeSnapshot({ startMs: 0, endMs: 20_000, pageSize: 128 })

        expect(snapshot).toHaveLength(1_500)
        expect(new Set(snapshot.map(({ roundId }) => roundId)).size).toBe(1_500)
        expect(snapshot.every(({ revision }) => revision === 2)).toBe(true)
    })

    it("bounds a window holding more rounds than maxRounds", async () => {
        const repository = new TaskApiRequestRoundRepository({ taskId: "task-a", location: path.join(root, "cap.db") })
        repositories.push(repository)
        const total = 2_000
        await repository.append(
            Array.from({ length: total }, (_, index) =>
                round(`task-a:request-a:provider:${index.toString().padStart(5, "0")}`, 1, 10_000 + index),
            ),
        )

        const snapshot = await repository.readRangeSnapshot({ startMs: 0, endMs: 20_000, pageSize: 128, maxRounds: 256 })

        expect(snapshot).toHaveLength(256)
        expect(snapshot.at(-1)?.completedAtMs).toBe(10_000 + total - 1)
    })

    it("keeps the same round coverage when a round stores more revisions", async () => {
        const revisionsPerRound = [1, 4]
        const coverage = await Promise.all(
            revisionsPerRound.map(async (revisions) => {
                const location = path.join(root, `coverage-${revisions}.db`)
                const repository = new TaskApiRequestRoundRepository({ taskId: "task-a", location })
                repositories.push(repository)
                await repository.append(
                    Array.from({ length: 600 }, (_, index) => {
                        const completedAtMs = 10_000 + index
                        const roundId = `task-a:request-a:provider:${index.toString().padStart(5, "0")}`
                        return Array.from({ length: revisions }, (_, revision) => round(roundId, revision, completedAtMs))
                    }).flat(),
                )
                return repository.readRangeSnapshot({ startMs: 0, endMs: 20_000, pageSize: 128, maxRounds: 400 })
            }),
        )

        // The budget counts rounds, so quadrupling revisions must not shrink coverage.
        expect(coverage[0]).toHaveLength(400)
        expect(coverage[1]).toHaveLength(400)
        expect(new Set(coverage[1]?.map(({ roundId }) => roundId)).size).toBe(400)
        expect(coverage[1]?.every(({ revision }) => revision === 3)).toBe(true)
        expect(coverage[1]?.at(-1)?.completedAtMs).toBe(coverage[0]?.at(-1)?.completedAtMs)
    })

    it("does not re-run the window per page as the history grows", async () => {
        const smallPath = path.join(root, "scaling-small.db")
        const largePath = path.join(root, "scaling-large.db")
        const build = async (location: string, rounds: number) => {
            const repository = new TaskApiRequestRoundRepository({ taskId: "task-a", location })
            repositories.push(repository)
            await repository.append(
                Array.from({ length: rounds }, (_, index) => {
                    const completedAtMs = 10_000 + index
                    const roundId = `task-a:request-a:provider:${index.toString().padStart(6, "0")}`
                    return [round(roundId, 0, completedAtMs), round(roundId, 1, completedAtMs)]
                }).flat(),
            )
            return repository
        }
        const small = await build(smallPath, 1_000)
        const large = await build(largePath, 4_000)

        const measure = async (repository: TaskApiRequestRoundRepository) => {
            // Warm the page so the comparison measures the window work, not setup.
            await repository.readRangeSnapshot({ startMs: 0, endMs: 30_000, pageSize: 128 })
            const startedAt = performance.now()
            await repository.readRangeSnapshot({ startMs: 0, endMs: 30_000, pageSize: 128 })
            return performance.now() - startedAt
        }
        const smallMs = await measure(small)
        const largeMs = await measure(large)

        // 4x the rows means 4x the pages. A per-page window re-run makes the cost grow
        // with pages x rows (16x here); one bounded read grows about linearly (<=8x).
        expect(largeMs).toBeLessThanOrEqual(smallMs * 8 + 40)
    })

    it("does not repeat an initialization failure while closing", async () => {
        const repository = new TaskApiRequestRoundRepository({ taskId: "task-a", location: root })
        repositories.push(repository)

        await expect(repository.readRecent()).rejects.toThrow()
        await expect(repository.close()).resolves.toBeUndefined()
    })

    it("aggregates cumulative usage across all rounds beyond the 32,768 chart window and uses each round's latest revision", async () => {
        const location = path.join(root, "cumulative-full.db")
        const repository = new TaskApiRequestRoundRepository({ taskId: "task-a", location })
        repositories.push(repository)

        // 33,000 rounds exceeds DEFAULT_RANGE_MAX_ROUNDS (32,768); lifetime totals must include every round.
        const totalRounds = 33_000
        const batchSize = 2_000
        for (let start = 0; start < totalRounds; start += batchSize) {
            const batch: ApiRequestRoundRecord[] = []
            const end = Math.min(totalRounds, start + batchSize)
            for (let index = start; index < end; index++) {
                const roundId = `task-a:request-a:provider:${index.toString().padStart(6, "0")}`
                const completedAtMs = 10_000 + index
                // revision 0 carries no usage; revision 1 carries exact usage.
                batch.push(round(roundId, 0, completedAtMs), {
                    ...round(roundId, 1, completedAtMs),
                    totalCost: 0.01,
                    currency: "USD",
                })
            }
            await repository.append(batch)
        }
        // Append a higher revision on round 0 to prove revision 1 is superseded rather than double-counted.
        await repository.append([
            {
                ...round("task-a:request-a:provider:000000", 2, 10_000),
                inputTokens: 500,
                outputTokens: 60,
                cacheWriteTokens: 40,
                cacheReadTokens: 130,
                totalCost: 0.05,
                currency: "USD",
            },
        ])
        // Append an aborted round with usageQuality="none" to ensure it contributes zero without crowding out older rounds.
        await repository.append([{ ...round("task-a:request-a:provider:999999", 0, 50_000), status: "aborted" }])

        const cumulative = await repository.readCumulativeUsage()

        // 32,999 rounds at (100, 20, 10, 30, $0.01) + round 0 rev 2 at (500, 60, 40, 130, $0.05)
        expect(cumulative).toMatchObject({
            degraded: false,
            inputTokens: 32_999 * 100 + 500,
            outputTokens: 32_999 * 20 + 60,
            cacheWriteTokens: 32_999 * 10 + 40,
            cacheReadTokens: 32_999 * 30 + 130,
            cacheNumerator: 32_999 * 30 + 130,
            cacheDenominator: 32_999 * 140 + 670,
            currency: "USD",
        })
        expect(cumulative.totalCost).toBeCloseTo(32_999 * 0.01 + 0.05, 5)
    })

    it("omits currency when exact rounds span multiple currencies", async () => {
        const location = path.join(root, "mixed-currency.db")
        const repository = new TaskApiRequestRoundRepository({ taskId: "task-a", location })
        repositories.push(repository)
        await repository.append([
            { ...round("task-a:request-a:provider:0", 1, 3_000), totalCost: 0.1, currency: "USD" },
            { ...round("task-a:request-a:provider:1", 1, 4_000), totalCost: 0.5, currency: "CNY" },
        ])

        const cumulative = await repository.readCumulativeUsage()
        expect(cumulative.currency).toBeUndefined()
        expect(cumulative.totalCost).toBeCloseTo(0.6, 5)
    })

    it("preserves a persisted degraded legacy-import marker when reopened read-only", async () => {
        const location = path.join(root, "readonly-degraded.db")
        // Seed an exact round at ts=2_000 and an overlapping legacy message at ts=3_000 so the marker records degraded=true.
        const seedExact = new TaskApiRequestRoundRepository({ taskId: "task-a", location })
        repositories.push(seedExact)
        await seedExact.append([round("task-a:request-a:provider:0", 1, 2_000)])
        await seedExact.close()

        const overlappingMessages: UiMessage[] = [
            {
                ts: 3_000,
                type: "say",
                say: "api_req_started",
                text: JSON.stringify({ tokensIn: 999, tokensOut: 99, cacheReads: 500, cost: 0.5, currency: "USD" }),
            },
        ]
        const writable = new TaskApiRequestRoundRepository({
            taskId: "task-a",
            location,
            legacySource: { getAll: () => overlappingMessages },
            clock: () => 5_000,
        })
        repositories.push(writable)
        const writableCumulative = await writable.readCumulativeUsage()
        expect(writableCumulative.degraded).toBe(true)
        await writable.close()

        const readOnly = new TaskApiRequestRoundRepository({ taskId: "task-a", location, readOnly: true })
        repositories.push(readOnly)
        const readOnlyCumulative = await readOnly.readCumulativeUsage()
        expect(readOnlyCumulative.degraded).toBe(true)
        expect(readOnly.isDegraded()).toBe(true)
    })
})

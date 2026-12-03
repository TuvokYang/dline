import { writeFile } from "node:fs/promises"
import path from "node:path"
import { E2E_PROFILE_NAMES } from "@e2e/utils/api-profile"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { readExtensionHostRuntimeHealth } from "@e2e/utils/task-history-control-client"
import { expect, type Frame, type Locator, type Page } from "@playwright/test"
import type { RuntimeHealthSample } from "@/test/e2e-control/task-history-control"

const TASK_COUNT = 4
const ROUNDS = 24
const START_GATE = "concurrent-runtime-start"
const TARGET = "openai-compatible-chat"
const TIMING_PATTERN =
    /\[Task (\d+)\] API timing: request=(\d+), localPrepareMs=(\d+), upstreamTtfbMs=(\d+), streamMs=(\d+), totalMs=(\d+), activeTasks=(\d+)/g

interface Surface {
    frame: Frame
    tab?: Locator
    marker: string
}

function taskInput(marker: string): string {
    return `${marker}: process all diagnostic steps and report completion.`
}

function taskEnvelope(marker: string): string {
    return JSON.stringify(`<task>\n${taskInput(marker)}\n</task>`).slice(1, -1)
}

function percentile(values: number[], ratio: number): number {
    const sorted = [...values].sort((left, right) => left - right)
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))] ?? 0
}

function timings(output: string) {
    return Array.from(output.matchAll(TIMING_PATTERN), (match) => ({
        taskId: match[1],
        request: Number(match[2]),
        localPrepareMs: Number(match[3]),
        streamMs: Number(match[5]),
        totalMs: Number(match[6]),
        activeTasks: Number(match[7]),
    }))
}

async function createPanel(page: Page, marker: string): Promise<Surface> {
    const existing = new Set(page.frames())
    await page.getByRole("button", { name: "New Task", exact: true }).click()
    let frame: Frame | undefined
    await expect
        .poll(
            async () => {
                for (const candidate of page.frames()) {
                    if (existing.has(candidate) || candidate.isDetached() || !candidate.url().startsWith("vscode-webview://"))
                        continue
                    if (await candidate.locator("#root").count()) {
                        frame = candidate
                        return true
                    }
                }
                return false
            },
            { timeout: 30_000 },
        )
        .toBe(true)
    if (!frame) throw new Error("The concurrent Task panel was not created")
    await E2ETestHelper.dismissWhatsNewModal(frame)
    const groups = page.locator(".editor-group-container")
    const groupIndex = await groups.evaluateAll((elements) =>
        elements.findIndex((element) => element.classList.contains("active")),
    )
    if (groupIndex < 0) throw new Error("The active editor group was not found")
    const tabs = groups.nth(groupIndex).locator(".tabs-container > .tab")
    const tabIndex = await tabs.evaluateAll((elements) => elements.findIndex((element) => element.classList.contains("active")))
    if (tabIndex < 0) throw new Error("The active Task tab was not found")
    return { frame, marker, tab: tabs.nth(tabIndex) }
}

async function selectProfile(frame: Frame): Promise<void> {
    const switcher = frame.getByRole("button", { name: "Select model" })
    if ((await switcher.innerText()).trim() === E2E_PROFILE_NAMES.mockOpenAi) return
    await switcher.click()
    await frame
        .getByRole("option")
        .filter({ has: frame.getByText(E2E_PROFILE_NAMES.mockOpenAi, { exact: true }) })
        .click()
    await expect(switcher).toHaveText(E2E_PROFILE_NAMES.mockOpenAi)
}

function startSampler(directory: string) {
    const samples: Array<RuntimeHealthSample & { roundTripMs: number; receivedAtMs: number }> = []
    let stopped = false
    let failure: unknown
    const sampling = (async () => {
        const deadline = Date.now() + 180_000
        while (!stopped && Date.now() < deadline) {
            const started = performance.now()
            const health = await readExtensionHostRuntimeHealth(directory)
            samples.push({ ...health, roundTripMs: performance.now() - started, receivedAtMs: Date.now() })
            await new Promise<void>((resolve) => setTimeout(resolve, 100))
        }
    })().catch((error: unknown) => {
        failure = error
    })
    return {
        samples,
        async stop() {
            stopped = true
            await sampling
            if (failure) throw failure
        },
    }
}

/** Measures concurrent execution, not scrolling, tab-switch speed, or a fake token total. */
e2e(
    "Four Tasks execute sustained interleaved tool rounds without runtime slowdown",
    async ({ helper, openVSCode, server, userDataDir, workspaceDir }, testInfo) => {
        e2e.setTimeout(240_000)
        const directory = path.join(userDataDir, "task-history-control")
        const app = await openVSCode(workspaceDir, { DLINE_E2E_TASK_HISTORY_CONTROL_DIR: directory })
        let sampler: ReturnType<typeof startSampler> | undefined
        try {
            const page = await app.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            const sidebar = await helper.getSidebar(page)
            await E2ETestHelper.dismissWhatsNewModal(sidebar)
            await helper.signin(sidebar)
            const baseline = await readExtensionHostRuntimeHealth(directory, { collectGarbage: true })
            const markers = Array.from({ length: TASK_COUNT }, (_, index) => `E2E_RUNTIME_TASK_${index}`)
            const surfaces: Surface[] = [{ frame: sidebar, marker: markers[0] }]
            server.resetOpenAiMock()
            for (const [index, marker] of markers.entries()) {
                const file = `runtime-evidence-${index}.txt`
                await writeFile(path.join(workspaceDir, file), `${marker}_FILE_EVIDENCE\n`, "utf8")
                for (let round = 0; round <= ROUNDS; round++) {
                    const id = `call_runtime_${index}_${round}`
                    const text = Array.from(
                        { length: 32 },
                        (_, line) =>
                            `${marker} round=${round} observation=${line}: processing independently identified evidence ${index * 10_000 + round * 100 + line}; preserve the original diagnostic and continue the next local step.\n`,
                    ).join("")
                    server.enqueueOpenAiResponses({
                        type: "tool",
                        id,
                        name: round === ROUNDS ? "attempt_completion" : round % 6 === 0 ? "read_file" : "working_respond",
                        arguments:
                            round === ROUNDS
                                ? { result: `${marker}_DONE` }
                                : round % 6 === 0
                                  ? { path: file }
                                  : { response: text },
                        matchRequestContract: true,
                        expectedRequestIncludes: [taskEnvelope(marker)],
                        expectedRequestExcludes: markers.filter((other) => other !== marker).map(taskEnvelope),
                        expectedToolResultCount: round,
                        requireCompleteToolPairing: true,
                        ...(round === 0 ? { holdUntilReleased: START_GATE } : {}),
                        toolArgumentChunkSize: 128,
                        toolArgumentChunkDelayMs: 5,
                        usage: { inputTokens: 1_000 + round * 1_000, outputTokens: 100 },
                    })
                }
            }
            sampler = startSampler(directory)
            const startedAt = Date.now()
            for (const [index, marker] of markers.entries()) {
                const surface = index === 0 ? surfaces[0] : await createPanel(page, marker)
                if (index > 0) surfaces.push(surface)
                await selectProfile(surface.frame)
                await surface.frame.getByTestId("chat-input").fill(taskInput(surface.marker))
                await surface.frame.getByTestId("send-button").click()
                await expect
                    .poll(() => server.getMockConsumptions(TARGET).filter((entry) => entry.toolCallId?.endsWith("_0")).length, {
                        timeout: 30_000,
                    })
                    .toBe(surfaces.indexOf(surface) + 1)
            }
            // Every Task is inside its own held provider request before any is released.
            const firstCalls = server.getMockConsumptions(TARGET)
            expect(firstCalls).toHaveLength(TASK_COUNT)
            expect(firstCalls.every((entry) => entry.abortedAtMs === undefined && entry.contractError === undefined)).toBe(true)
            server.releaseResponseGate(START_GATE)
            const expectedRequests = TASK_COUNT * (ROUNDS + 1)
            await expect
                .poll(
                    () => {
                        const entries = server.getMockConsumptions(TARGET)
                        const failed = entries.find(
                            (entry) => entry.contractError !== undefined || entry.responseType === "error",
                        )
                        if (failed) throw new Error(`Concurrent runtime mock contract failed: ${JSON.stringify(failed)}`)
                        return entries.length
                    },
                    { timeout: 150_000 },
                )
                .toBe(expectedRequests)
            for (const surface of surfaces) {
                if (surface.tab) await surface.tab.click()
                await expect(surface.frame.getByText(`${surface.marker}_DONE`, { exact: false }).last()).toBeVisible({
                    timeout: 30_000,
                })
                await expect(surface.frame.getByTestId("error-retry-box")).toHaveCount(0)
            }
            await sampler.stop()
            const samples = sampler.samples
            sampler = undefined
            await expect
                .poll(async () => timings(await E2ETestHelper.readDlineOutput(userDataDir)).length, { timeout: 15_000 })
                .toBe(expectedRequests)
            const api = timings(await E2ETestHelper.readDlineOutput(userDataDir))
            const taskIds = [...new Set(api.map((entry) => entry.taskId))]
            expect(taskIds).toHaveLength(TASK_COUNT)
            const perTask = taskIds.map((taskId) => {
                const rows = api.filter((entry) => entry.taskId === taskId).sort((left, right) => left.request - right.request)
                expect(rows).toHaveLength(ROUNDS + 1)
                const early = rows.slice(1, 9).map((entry) => entry.localPrepareMs)
                const late = rows.slice(-8).map((entry) => entry.localPrepareMs)
                return {
                    taskId,
                    earlyP95: percentile(early, 0.95),
                    lateP95: percentile(late, 0.95),
                    maxPrepareMs: Math.max(...rows.map((entry) => entry.localPrepareMs)),
                }
            })
            // Response finish to next request includes the entire intervening local turn path.
            const cycles = markers.map((marker, index) => {
                const entries = server
                    .getMockConsumptions(TARGET)
                    .filter((entry) => entry.toolCallId?.startsWith(`call_runtime_${index}_`))
                expect(entries).toHaveLength(ROUNDS + 1)
                const gaps = entries.slice(1).map((entry, round) => {
                    const finished = entries[round].completedAtMs
                    if (finished === undefined) throw new Error(`Runtime response did not finish: ${index}/${round}`)
                    return entry.receivedAtMs - finished
                })
                return {
                    marker,
                    earlyP95: percentile(gaps.slice(0, 8), 0.95),
                    lateP95: percentile(gaps.slice(-8), 0.95),
                    maxGapMs: Math.max(...gaps),
                    gaps,
                }
            })
            const closeMs: number[] = []
            for (const surface of [...surfaces].reverse()) {
                if (surface.tab) await surface.tab.click()
                const started = performance.now()
                const close = surface.frame.getByRole("button", { name: "Close Task", exact: true })
                await close.click()
                await expect(close).toHaveCount(0, { timeout: 10_000 })
                await expect(surface.frame.getByTestId("chat-input")).toBeEnabled()
                closeMs.push(performance.now() - started)
            }
            const retained = await readExtensionHostRuntimeHealth(directory, { collectGarbage: true })
            const cpuMs =
                (retained.cpuUserMicros + retained.cpuSystemMicros - baseline.cpuUserMicros - baseline.cpuSystemMicros) / 1_000
            const elapsedMs = Date.now() - startedAt
            const metrics = {
                maxControlMs: Math.max(...samples.map((sample) => sample.roundTripMs)),
                maxEventLoopMs: Math.max(...samples.map((sample) => sample.eventLoopDelayMs)),
                maxSamplingMs: Math.max(...samples.map((sample) => sample.samplingDurationMs)),
                maxIntervalDelayMs: Math.max(...samples.map((sample) => sample.eventLoopMaxDelayMs)),
                cpuMs,
                cpuPerWall: cpuMs / elapsedMs,
                maxCloseMs: Math.max(...closeMs),
            }
            const report = {
                taskCount: TASK_COUNT,
                rounds: ROUNDS,
                expectedRequests,
                elapsedMs,
                metrics,
                perTask,
                cycles,
                closeMs,
                baseline,
                retained,
                samples,
                api,
            }
            console.log(`[concurrent-task-runtime] ${JSON.stringify({ ...report, samples: samples.length, api: api.length })}`)
            const reportPath = testInfo.outputPath("concurrent-task-runtime.json")
            await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
            await testInfo.attach("concurrent-task-runtime", { path: reportPath, contentType: "application/json" })
            expect.soft(samples.length).toBeGreaterThan(10)
            expect.soft(metrics.maxControlMs).toBeLessThan(1_000)
            expect.soft(metrics.maxEventLoopMs).toBeLessThan(250)
            expect.soft(metrics.maxCloseMs).toBeLessThan(5_000)
            for (const task of perTask) {
                expect.soft(task.maxPrepareMs).toBeLessThan(8_000)
                expect
                    .soft(task.lateP95, `Task ${task.taskId} local preparation must not progressively multiply`)
                    .toBeLessThan(Math.max(500, task.earlyP95 * 3))
            }
            for (const cycle of cycles) {
                expect.soft(cycle.maxGapMs).toBeLessThan(8_000)
                expect
                    .soft(cycle.lateP95, `${cycle.marker} complete local turn work must not progressively multiply`)
                    .toBeLessThan(Math.max(500, cycle.earlyP95 * 3))
            }
            expect(
                server
                    .getMockConsumptions(TARGET)
                    .every((entry) => entry.contractError === undefined && entry.abortedAtMs === undefined),
            ).toBe(true)
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
        } finally {
            server.releaseResponseGate(START_GATE)
            try {
                await sampler?.stop()
                await testInfo.attach("concurrent-runtime-attempts", {
                    body: Buffer.from(JSON.stringify(server.getMockConsumptions(TARGET), null, 2)),
                    contentType: "application/json",
                })
            } finally {
                await app.close()
            }
        }
    },
)

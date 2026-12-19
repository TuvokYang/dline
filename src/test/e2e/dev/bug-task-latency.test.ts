import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { closeElectronHost } from "@e2e/utils/host-lifecycle"
import { steer, timings } from "@e2e/utils/latency"
import { readExtensionHostRuntimeHealth, requestTaskHistoryControl } from "@e2e/utils/task-history-control-client"
import { rewriteTaskUiMessages, snapshotTaskIds, waitForNewTaskId, waitForTaskRelease } from "@e2e/utils/task-instance-store"
import { expect } from "@playwright/test"
import type { UiMessage } from "@shared/ExtensionMessage"
import { openUiMessageRows, UI_MESSAGE_WRITER } from "@/core/storage/messages/openUiMessageRows"

function rows(length: number, before: number): UiMessage[] {
    return Array.from({ length }, (_, i) => ({
        type: "say",
        say: "text",
        text: `${i} ${"x".repeat(800)}`,
        ts: before - length + i,
    }))
}

e2e("Steering and history", async ({ helper, openVSCode, server, userDataDir, workspaceDir, dlineDocsDir }, info) => {
    const directory = path.join(userDataDir, "task-history-control")
    for (let index = 0; index < 3; index++) {
        const peer = `peer-${index}`
        await mkdir(path.join(directory, "tasks", peer), { recursive: true })
        const store = await openUiMessageRows(path.join(directory, "tasks", peer), UI_MESSAGE_WRITER)
        try {
            await store.insert(rows(6000, 10000).map((message, ordinal) => ({ message, ordinal, ts: message.ts })))
        } finally {
            await store.close()
        }
    }
    const app = await openVSCode(
        workspaceDir,
        { DLINE_E2E_TASK_HISTORY_CONTROL_DIR: directory },
        { sourceExtensionPath: process.env.DLINE_LATENCY_SOURCE },
    )
    const samples: Record<string, number[]> = {}
    const deliveries: { taskId: string; request: number; label: string }[] = []
    const record = (key: string, value: number) => (samples[key] ??= []).push(value)
    try {
        const page = await app.firstWindow()
        await page.bringToFront()
        // Electron can still clamp a visible but occluded window to one frame per second on Windows.
        await app.evaluate(({ BrowserWindow }) => {
            for (const window of BrowserWindow.getAllWindows()) window.webContents.setBackgroundThrottling(false)
        })
        await E2ETestHelper.openClineSidebar(page)
        const frame = await helper.getSidebar(page)
        await E2ETestHelper.dismissWhatsNewModal(frame)
        await helper.signin(frame)
        const start = await readExtensionHostRuntimeHealth(directory)
        const input = frame.getByTestId("chat-input")
        const close = frame.getByRole("button", { name: "Close Task", exact: true })
        const receipt = async (count: number, text: string) => {
            await expect.poll(() => server.openAiRequestCount, { intervals: [10] }).toBe(count)
            const entry = server.getMockConsumptions()[count - 1]
            expect(entry.contractError).toBeUndefined()
            expect(JSON.stringify(entry.requestBody).split(text)).toHaveLength(2)
            return entry.receivedAtMs
        }
        for (let i = 0; i < 40; i++) {
            const before = await snapshotTaskIds(dlineDocsDir)
            const task = `LATENCY_${i}_START`
            const groups = [0, 200, 6000, 0] as const
            server.resetOpenAiMock()
            for (const round of groups.keys()) {
                server.enqueueOpenAiResponses({
                    type: "tool",
                    id: `step_${i}_${round}`,
                    name: "working_respond",
                    arguments: { response: `Step ${round}` },
                    holdUntilReleased: `${task}_${round}`,
                    requireCompleteToolPairing: true,
                })
            }
            for (const suffix of ["done", "continued"]) {
                server.enqueueOpenAiResponses({
                    type: "tool",
                    id: `${suffix}_${i}`,
                    name: "attempt_completion",
                    arguments: { result: `${task}_${suffix}` },
                    requireCompleteToolPairing: true,
                })
            }
            await input.fill(task)
            const sent = Date.now()
            await frame.getByTestId("send-button").click()
            record("new", (await receipt(1, task)) - sent)
            const id = await waitForNewTaskId(dlineDocsDir, before)
            for (const round of groups.keys()) {
                const index = process.env.DLINE_LATENCY_ROTATE === "1" ? (round + i) % groups.length : round
                const size = groups[index]
                const label = index === 3 ? "repeat" : String(size)
                const armed = await requestTaskHistoryControl(directory, { action: "arm-queue-load", size })
                expect(armed.success, armed.error).toBe(true)
                const marker = `STEER_${i}_${round}_`
                const { submittedAt, ...ui } = await steer(frame, marker)
                for (const [key, value] of Object.entries(ui)) record(`${label}.${key}`, value)
                const confirmed = Date.now()
                expect(server.openAiRequestCount).toBe(round + 1)
                server.releaseResponseGate(`${task}_${round}`)
                const released = Date.now()
                const timing = await requestTaskHistoryControl(directory, { action: "queue-timing" })
                expect(timing.queueTiming?.counts, timing.error).toEqual(size ? [size, size, size] : [])
                record(`${label}.durable`, timing.queueTiming!.durableMs)
                record(`${label}.peers`, timing.queueTiming!.peerMs)
                const received = await receipt(round + 2, `${marker}x`)
                const finished = server.getMockConsumptions()[round].completedAtMs!
                record(`${label}.hold`, released - confirmed)
                record(`${label}.stream`, finished - released)
                expect(submittedAt).toBeGreaterThan(0)
                expect(received).toBeGreaterThanOrEqual(submittedAt)
                record(`${label}.keyToReceipt`, received - submittedAt)
                record(`${label}.next`, received - finished)
                deliveries.push({ taskId: id, request: round + 2, label })
                record(`round${round}.next`, received - finished)
                await expect(frame.getByTestId("input-queue-toggle")).toHaveCount(0)
            }
            await expect(frame.getByText(`${task}_done`, { exact: true }).last()).toBeVisible()
            await close.click()
            await expect(close).toHaveCount(0)
            await waitForTaskRelease(dlineDocsDir, id)
            for (const length of [0, 6000]) {
                if (length) {
                    await rewriteTaskUiMessages(dlineDocsDir, id, (messages) => {
                        const added = length - messages.length
                        return [
                            { ...messages[0], ts: messages[0].ts - added },
                            ...rows(added, messages[0].ts + 1),
                            ...messages.slice(1),
                        ]
                    })
                }
                const recent = frame.getByText(task, { exact: true }).last()
                await expect(recent).toBeVisible()
                // Sample from the click itself, independently of Playwright's visibility retry schedule.
                const paint = await recent.evaluateHandle((target, marker) => {
                    let elapsed: number | undefined
                    let frameId: number
                    const start = () => {
                        const clicked = performance.now()
                        const visible = (element: Element | null) =>
                            element && element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden"
                        const sample = () => {
                            const result = document.querySelector('[data-testid="completion-output-scroll"]')
                            const composer = document.querySelector('[data-testid="chat-input"]')
                            const bounds = result?.getBoundingClientRect()
                            const viewport = result?.closest('[data-virtuoso-scroller="true"]')?.getBoundingClientRect()
                            if (
                                bounds &&
                                viewport &&
                                bounds.top < viewport.bottom &&
                                bounds.bottom > viewport.top &&
                                result?.textContent?.includes(marker) &&
                                visible(result) &&
                                visible(document.querySelector('[aria-label="Close Task"], [title="Close Task"]')) &&
                                visible(composer) &&
                                composer?.getAttribute("aria-disabled") !== "true" &&
                                !composer?.matches(":disabled")
                            ) {
                                elapsed = performance.now() - clicked
                                return
                            }
                            frameId = requestAnimationFrame(sample)
                        }
                        frameId = requestAnimationFrame(sample)
                    }
                    target.ownerDocument.addEventListener("click", start, { capture: true, once: true })
                    return async () => {
                        await new Promise(requestAnimationFrame)
                        cancelAnimationFrame(frameId)
                        return elapsed
                    }
                }, `${task}_done`)
                const opened = performance.now()
                await recent.click()
                await expect(close).toBeVisible()
                await expect(frame.getByText(`${task}_done`, { exact: true }).last()).toBeVisible()
                await expect(input).toBeEnabled()
                record(`window${length}`, performance.now() - opened)
                await expect(frame.getByTestId("completion-output-scroll").filter({ hasText: `${task}_done` })).toBeInViewport()
                const painted = await paint.evaluate((finish) => finish())
                await paint.dispose()
                expect(painted).toBeDefined()
                record(`clickToFrame${length}`, painted!)
                if (length) {
                    const reply = `REPLY_${i}_END`
                    await input.fill(reply)
                    const resumed = Date.now()
                    await input.press("Enter")
                    record("resume", (await receipt(6, reply)) - resumed)
                    await expect(frame.getByText(`${task}_continued`, { exact: true }).last()).toBeVisible()
                }
                const closing = performance.now()
                await close.click()
                await expect(close).toHaveCount(0)
                await waitForTaskRelease(dlineDocsDir, id)
                record(`close${length}`, performance.now() - closing)
            }
            const health = await readExtensionHostRuntimeHealth(directory)
            record("loop", health.eventLoopMaxDelayMs)
            record("heapMB", health.heapUsedBytes / 1e6)
            record("cpuMs", (health.cpuSystemMicros + health.cpuUserMicros - start.cpuSystemMicros - start.cpuUserMicros) / 1000)
        }
        const log = await E2ETestHelper.readDlineOutput(userDataDir)
        // The reopened session restarts at request 1. Only match the four live follow-ups.
        const offloaded = Array.from(log.matchAll(/\[History\] Loaded 6000 rows from read-only snapshot/g)).length
        console.log("Worker snapshots", offloaded)
        if (!process.env.DLINE_LATENCY_SOURCE) expect(offloaded).toBeGreaterThanOrEqual(120)
        const api = timings(log)
        for (const { taskId, request, label } of deliveries) {
            const matches = api.filter((entry) => entry.taskId === taskId && entry.request === request)
            expect(matches).toHaveLength(1)
            record(`${label}.prepare`, matches[0].localPrepareMs)
        }
        const tails = samples["6000.next"]
            .map((next, index) => ({ index, next, read: samples["6000.peers"][index], prepare: samples["6000.prepare"][index] }))
            .sort((a, b) => b.next - a.next)
        console.log("Longest mixed follow-ups (ms)", tails.slice(0, 3))
        for (const match of log.matchAll(/\[(TaskInitPerf|ControllerClosePerf)\] phase=(\w+).*?durationMs=(\d+)/g)) {
            record(`${match[1]}.${match[2]}`, Number(match[3]))
        }
        await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
    } finally {
        await closeElectronHost(app)
        const report = info.outputPath("latency.json")
        await writeFile(report, JSON.stringify(samples), "utf8")
        await info.attach("latency", { path: report, contentType: "application/json" })
        for (const [key, values] of Object.entries(samples)) {
            values.sort((a, b) => a - b)
            console.log(key, values.length, ...[0.5, 0.95, 1].map((p) => values[Math.ceil(p * values.length) - 1].toFixed(2)))
        }
    }
})

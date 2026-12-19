import { watch } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { E2E_PROFILE_NAMES } from "@e2e/utils/api-profile"
import { expectComposerText } from "@e2e/utils/composer"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { closeElectronHost } from "@e2e/utils/host-lifecycle"
import { createPanel, steer } from "@e2e/utils/latency"
import { readExtensionHostRuntimeHealth } from "@e2e/utils/task-history-control-client"
import { snapshotTaskIds, waitForNewTaskId, waitForTaskRelease } from "@e2e/utils/task-instance-store"
import { closeWorkCapabilities, openWorkCapabilities, selectWorkCapabilityTab } from "@e2e/utils/work/policy-resources"
import { finishWorkSettings, getWorkProfileCard, openWorkSettings } from "@e2e/utils/work/profiles-policies"
import { expect, type Frame } from "@playwright/test"

const peers = [0, 1, 2]
const blocks = 4
const pairs = 10
const stages = 6
const rounds = pairs * stages
const chat = E2E_PROFILE_NAMES.mockOpenAi
const other = E2E_PROFILE_NAMES.mockOpenAiResponses
const envelope = (marker: string) => JSON.stringify(`<task>\n${marker}\n</task>`).slice(1, -1)
const selector = (frame: Frame) => frame.getByRole("button", { name: "Select model", exact: true })
const option = (frame: Frame, name: string) => frame.getByRole("option").filter({ has: frame.getByText(name, { exact: true }) })
const tick = () => Number(process.hrtime.bigint() / 1_000_000n)

async function startSearch(directory: string, index: number, release: () => void) {
    // Observe the first creation, not the end of a polled file write on a busy host.
    const watcher = watch(directory)
    let timeout: NodeJS.Timeout | undefined
    try {
        await new Promise<void>((resolve, reject) => {
            timeout = setTimeout(() => reject(new Error(`Missing search spawn ${index}`)), 5000)
            watcher.on("error", reject)
            watcher.on("change", (_, file) => {
                if (file === `search-${index}.response.json`) resolve()
            })
            release()
        })
    } finally {
        clearTimeout(timeout)
        watcher.close()
    }
}

async function seed(workspace: string) {
    const rules = path.join(workspace, ".agents", "rules")
    const skill = path.join(workspace, ".agents", "skills", "sample-policy")
    await mkdir(rules, { recursive: true })
    await mkdir(skill, { recursive: true })
    await writeFile(path.join(rules, "latency-policy.md"), "# Sample policy\nUse local fixtures.\n")
    await writeFile(
        path.join(skill, "SKILL.md"),
        "---\nname: sample-policy\ndescription: Local sample\n---\nUse local fixtures.\n",
    )
    const filler = `${"z".repeat(1024)}\n`.repeat(65536)
    await writeFile(path.join(workspace, "search-input.txt"), `${filler}before\nmatch\nafter\n${"Q\n".repeat(1600)}`)
}

async function send(frame: Frame, marker: string) {
    const input = frame.getByTestId("chat-input")
    await input.click()
    await input.fill(marker)
    await expectComposerText(input, marker)
    await expect(frame.getByTestId("send-button")).toHaveAttribute("aria-disabled", "false")
    await input.press("Enter")
}

async function closeTask(frame: Frame) {
    const close = frame.getByRole("button", { name: "Close Task", exact: true })
    await close.click()
    await expect(close).toHaveCount(0)
    await expect(frame.getByTestId("chat-input")).toBeEnabled()
}

e2e("Three searches vs foreground", async ({ helper, openVSCode, server, userDataDir, workspaceDir, dlineDocsDir }, info) => {
    await seed(workspaceDir)
    const directory = path.join(userDataDir, "task-history-control")
    const app = await openVSCode(workspaceDir, {
        DLINE_E2E_TASK_HISTORY_CONTROL_DIR: directory,
        DLINE_E2E_STATE_BUILD_TIMING: "true",
        DLINE_E2E_SEARCH_TIMING: "true",
    })
    const samples: Record<string, number[]> = {}
    const actions: Array<{ key: string; start: number; end: number; offset: number }> = []
    const healthSample = async () => {
        const start = tick()
        const sample = await readExtensionHostRuntimeHealth(directory)
        expect(sample.monotonicMs).toBeGreaterThanOrEqual(start)
        expect(sample.monotonicMs).toBeLessThanOrEqual(tick())
        return sample
    }
    const record = (key: string, value: number) => (samples[key] ??= []).push(value)
    const gates = new Set<string>()
    const release = (name: string) => {
        server.releaseResponseGate(name)
        gates.delete(name)
    }
    const waitForCalls = async (ids: string[]) => {
        await expect
            .poll(
                () => {
                    const calls = server.getMockConsumptions("openai-compatible-chat")
                    for (const call of calls) {
                        if (call.contractError || call.abortedAtMs) {
                            throw new Error(call.contractError ?? "Unexpected aborted request")
                        }
                    }
                    return ids.every((id) => calls.some((entry) => entry.toolCallId === id))
                },
                { intervals: [15] },
            )
            .toBe(true)
    }
    try {
        const page = await app.firstWindow()
        await page.bringToFront()
        await app.evaluate(({ BrowserWindow }) => {
            for (const window of BrowserWindow.getAllWindows()) window.webContents.setBackgroundThrottling(false)
        })
        await E2ETestHelper.openClineSidebar(page)
        const sidebar = await helper.getSidebar(page)
        await E2ETestHelper.dismissWhatsNewModal(sidebar)
        await helper.signin(sidebar)
        const panels: Awaited<ReturnType<typeof createPanel>>[] = []
        const initial = await healthSample()
        for (let block = 0; block < blocks; block++) {
            server.resetOpenAiMock()
            const gate = (round: number) => `search_${block}_${round}`
            const calls = (round: number) => peers.map((peer) => `${gate(round)}_${peer}`)
            const markers = peers.map((peer) => `SEARCHER_${block}_${peer}`)
            for (let round = 0; round <= rounds; round++) {
                const done = round === rounds
                if (!done) gates.add(gate(round))
                for (const peer of peers) {
                    const dense = round % stages === (block + Math.floor(round / stages)) % stages
                    const previousDense = (round - 1) % stages === (block + Math.floor((round - 1) / stages)) % stages
                    server.enqueueOpenAiResponses({
                        type: "tool",
                        id: calls(round)[peer],
                        name: done ? "attempt_completion" : "search_files",
                        arguments: done
                            ? { result: `${markers[peer]}_DONE` }
                            : {
                                  path: ".",
                                  regex: `^${dense ? "Q" : "match"}$|^absent_${round}$`,
                                  file_pattern: "search-input.txt",
                              },
                        matchRequestContract: true,
                        expectedRequestIncludes: [envelope(markers[peer])],
                        expectedToolResultCount: round,
                        expectedToolResults: round
                            ? [{ callId: calls(round - 1)[peer], contentIncludes: previousDense ? " | Q" : " | match" }]
                            : [],
                        requireCompleteToolPairing: true,
                        holdUntilReleased: done ? undefined : gate(round),
                        usage: { inputTokens: 2000 + round * 1000, outputTokens: 30 },
                    })
                }
            }
            const peerIds: string[] = []
            for (const peer of peers) {
                if (block === 0) panels.push(await createPanel(page, markers[peer]))
                const { tab, frame } = panels[peer]
                await tab.click()
                await expect(selector(frame)).toHaveText(chat)
                const before = await snapshotTaskIds(dlineDocsDir)
                await send(frame, markers[peer])
                await waitForCalls([calls(0)[peer]])
                peerIds.push(await waitForNewTaskId(dlineDocsDir, before))
            }
            let round = 0
            for (let sample = 0; sample < pairs * 2; sample++) {
                const loaded = (sample + block) % 2 === 1
                const group = loaded ? "search" : "idle"
                const measure = async (name: string, action: () => Promise<void>) => {
                    if (loaded) {
                        const index = (block * rounds + round) * peers.length + 1
                        await startSearch(directory, index, () => release(gate(round)))
                    }
                    const start = tick()
                    await action()
                    const end = tick()
                    const key = `${group}.${name}`
                    actions.push({ key, start, end, offset: (block * rounds + round) * peers.length })
                    record(key, end - start)
                    if (loaded) await waitForCalls(calls(++round))
                }
                const marker = `FOREGROUND_${block}_${sample}`
                const input = `QUEUED_${block}_${sample}_`
                gates.add(marker)
                server.enqueueOpenAiResponses(
                    {
                        type: "tool",
                        id: marker,
                        name: "working_respond",
                        arguments: { response: "Read the selection." },
                        matchRequestContract: true,
                        expectedRequestIncludes: [envelope(marker)],
                        holdUntilReleased: marker,
                    },
                    {
                        type: "tool",
                        id: `${marker}_done`,
                        name: "attempt_completion",
                        arguments: { result: `${marker}_DONE` },
                        matchRequestContract: true,
                        expectedRequestIncludes: [envelope(marker), `${input}x`],
                        requireCompleteToolPairing: true,
                    },
                )
                const before = await snapshotTaskIds(dlineDocsDir)
                await send(sidebar, marker)
                await waitForCalls([marker])
                const task = await waitForNewTaskId(dlineDocsDir, before)
                await measure("settings", async () => {
                    await openWorkSettings(page, sidebar)
                    await expect(getWorkProfileCard(sidebar, chat)).toBeVisible()
                })
                await finishWorkSettings(sidebar)
                await measure("rules", async () => {
                    const popup = await openWorkCapabilities(sidebar)
                    await selectWorkCapabilityTab(sidebar, "Rules")
                    await expect(popup.getByText("latency-policy.md", { exact: true })).toBeVisible()
                })
                await measure("skills", async () => {
                    await selectWorkCapabilityTab(sidebar, "Skills")
                    await expect(sidebar.getByText("sample-policy", { exact: true })).toBeVisible()
                })
                await closeWorkCapabilities(sidebar)
                await measure("input", async () => {
                    const { submittedAt: _submittedAt, ...ui } = await steer(sidebar, input)
                    for (const [key, value] of Object.entries(ui)) record(`${group}.${key}`, value)
                })
                release(marker)
                await waitForCalls([`${marker}_done`])
                await expect(sidebar.getByText(`${marker}_DONE`, { exact: true }).last()).toBeVisible()
                await measure("options", async () => {
                    await selector(sidebar).click()
                    await expect(option(sidebar, other)).toBeVisible()
                })
                await measure("profile", async () => {
                    const selected = performance.now()
                    await option(sidebar, other).click()
                    await expect(selector(sidebar)).toHaveText(other)
                    record(`${group}.selection`, performance.now() - selected)
                    const file = path.join(dlineDocsDir, "tasks", task, "settings.json")
                    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
                        actModeProfile: other,
                        planModeProfile: other,
                    })
                })
                await closeTask(sidebar)
                await waitForTaskRelease(dlineDocsDir, task)
                await expect(selector(sidebar)).toHaveText(chat)
                const health = await healthSample()
                record(`${group}.loop`, health.eventLoopMaxDelayMs)
                record(`${group}.heapMB`, health.heapUsedBytes / 1e6)
                record(
                    "cpuMs",
                    (health.cpuSystemMicros + health.cpuUserMicros - initial.cpuSystemMicros - initial.cpuUserMicros) / 1000,
                )
            }
            expect(round).toBe(rounds)
            expect(server.openAiRequestCount).toBe((rounds + 1) * peers.length + pairs * 4)
            for (const peer of peers) {
                const { tab, frame } = panels[peer]
                await tab.click()
                await expect(frame.getByText(`${markers[peer]}_DONE`, { exact: true }).last()).toBeVisible()
                await closeTask(frame)
                await waitForTaskRelease(dlineDocsDir, peerIds[peer])
            }
        }
        const output = await E2ETestHelper.readDlineOutput(userDataDir)
        const searches = Array.from(output.matchAll(/\[SearchPerf\] start=(\d+) end=(\d+) lines=(\d+)/g), (hit) => ({
            start: Number(hit[1]),
            end: Number(hit[2]),
            lines: Number(hit[3]),
        })).sort((a, b) => a.start - b.start)
        await info.attach("search-overlap", {
            body: Buffer.from(JSON.stringify({ searches, actions })),
            contentType: "application/json",
        })
        for (const { key, start, end, offset } of actions) {
            const overlap = searches.filter((search) => search.start < end && search.end > start)
            record(`${key}.children`, overlap.length)
            if (key.startsWith("idle.")) expect(overlap).toHaveLength(0)
            else expect(searches.slice(offset, offset + peers.length)).toEqual(expect.arrayContaining(overlap))
        }
        for (const hit of output.matchAll(/\[SwitchPerf\] end=(\d+) rebuild=([\d.]+) flush=([\d.]+)/g)) {
            const action = actions.find(({ start, end, key }) => key.endsWith(".profile") && start <= +hit[1] && +hit[1] <= end)
            if (!action) continue
            record(`${action.key}.rebuild`, +hit[2])
            record(`${action.key}.flush`, +hit[3])
            record(`${action.key}.display`, action.end - +hit[1])
        }
        for (const hit of output.matchAll(/\[SearchPerf\] hits=(\d+) parse=([\d.]+) filter=([\d.]+) format=([\d.]+)/g)) {
            for (const [index, part] of ["parse", "filter", "format"].entries()) {
                record(`${Number(hit[1]) > 1 ? "dense" : "sparse"}.${part}`, Number(hit[index + 2]))
            }
        }
        for (const hit of output.matchAll(/\[(SettingsRepositoryPerf|SettingsPerf|ProfilePerf|StateUpdate)\] (.*)/g)) {
            for (const metric of hit[2].matchAll(/(firstFlushMs|durationMs|queueMs|lockWaitMs|buildMs|totalMs)=(\d+)/g)) {
                record(`${hit[1]}.${metric[1]}`, Number(metric[2]))
            }
        }
        expect(searches).toHaveLength(rounds * blocks * peers.length)
        for (const key of ["settings", "rules", "skills", "input", "options", "profile"]) {
            expect(samples[`search.${key}.children`].filter((count) => count > 0)).toHaveLength(blocks * pairs)
        }
        await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
    } finally {
        for (const gate of gates) release(gate)
        await closeElectronHost(app)
        const file = info.outputPath("search-latency.json")
        await writeFile(file, JSON.stringify(samples))
        await info.attach("search-latency", { path: file, contentType: "application/json" })
        for (const [key, values] of Object.entries(samples)) {
            values.sort((a, b) => a - b)
            console.log(key, values.length, ...[0.5, 0.95, 1].map((p) => values[Math.ceil(p * values.length) - 1].toFixed(2)))
        }
    }
})

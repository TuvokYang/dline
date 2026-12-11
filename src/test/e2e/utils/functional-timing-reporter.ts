import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import type { FullConfig, FullResult, Reporter, TestCase, TestResult, TestStep } from "@playwright/test/reporter"
import { HOST_TIMING_DIR, type HostEvent } from "./functional-host-timing"
import { E2E_RUN_ID } from "./run-context"

interface Interval {
    startAt: number
    endAt: number
}

function stepInterval(step: TestStep): Interval {
    const startAt = step.startTime.getTime()
    return { startAt, endAt: startAt + step.duration }
}

function mergeIntervals(intervals: Interval[], bounds: Interval): Interval[] {
    const clipped = intervals
        .map(({ startAt, endAt }) => ({ startAt: Math.max(startAt, bounds.startAt), endAt: Math.min(endAt, bounds.endAt) }))
        .filter(({ startAt, endAt }) => startAt < endAt)
        .sort((a, b) => a.startAt - b.startAt)
    const merged: Interval[] = []
    for (const interval of clipped) {
        const previous = merged.at(-1)
        if (previous && previous.endAt >= interval.startAt) previous.endAt = Math.max(previous.endAt, interval.endAt)
        else merged.push(interval)
    }
    return merged
}

function totalTime(intervals: readonly Interval[]): number {
    return intervals.reduce((total, { startAt, endAt }) => total + endAt - startAt, 0)
}

function isObservedWait(step: TestStep): boolean {
    // Playwright reports an assertion or explicit wait, not the auto-wait portion of an action.
    return (
        step.category === "expect" ||
        (step.category === "test.step" && step.title.startsWith("Wait: ")) ||
        (step.category === "pw:api" && /\bwait\s*for\b|\belement\s*handle\b/i.test(step.title))
    )
}

function collectWaits(steps: readonly TestStep[]): Interval[] {
    return steps.flatMap((step) => [
        ...(isObservedWait(step) && step.duration > 0 ? [stepInterval(step)] : []),
        ...collectWaits(step.steps),
    ])
}

function closeInterval(startAt: number | undefined, endAt: number | undefined): Interval[] {
    return startAt !== undefined && endAt !== undefined ? [{ startAt, endAt }] : []
}

function summarizeHost(events: HostEvent[]) {
    const at = (kind: HostEvent["kind"], window?: number) =>
        events.find((event) => event.kind === kind && (window === undefined || event.window === window))?.at
    const launch = events.find(({ kind }) => kind === "launch")
    if (!launch) throw new Error("Host timeline has no launch record")
    const firstWindow = events.find(({ kind }) => kind === "first-window")
    const sidebarAt = firstWindow ? at("sidebar-ready", firstWindow.window) : undefined
    const startup = closeInterval(launch.at, sidebarAt ?? at("first-window") ?? at("launch-failed") ?? at("close"))
    const shutdown = closeInterval(at("close"), at("exit"))
    return { hostId: launch.hostId, workerIndex: launch.workerIndex, startup, shutdown, events }
}

type Host = ReturnType<typeof summarizeHost>

function readHosts(outputDir: string, warnings: string[]): Host[] {
    const directory = join(outputDir, HOST_TIMING_DIR)
    if (!existsSync(directory)) return []
    const groups = new Map<string, HostEvent[]>()
    for (const file of readdirSync(directory)) {
        if (!/^\d+\.jsonl$/.test(file)) continue
        try {
            for (const line of readFileSync(join(directory, file), "utf8").split("\n").filter(Boolean)) {
                const event: HostEvent = JSON.parse(line)
                const existing = groups.get(event.hostId)
                if (existing) existing.push(event)
                else groups.set(event.hostId, [event])
            }
        } catch (error) {
            warnings.push(`Could not read ${file}: ${String(error)}`)
        }
    }
    return [...groups.values()].map(summarizeHost)
}

function summarizeBody(steps: TestStep[], hosts: Host[]) {
    // These are root hook steps emitted by the pinned Playwright runner immediately around its test callback.
    const before = steps.find((step) => step.category === "hook" && step.title === "Before Hooks")
    const after = steps.find((step) => step.category === "hook" && step.title === "After Hooks")
    if (!before || before.error || before.duration < 0 || !after) return
    const bounds = { startAt: stepInterval(before).endAt, endAt: after.startTime.getTime() }
    const waits = mergeIntervals(collectWaits(steps), bounds)
    const hostTime = mergeIntervals(
        hosts.flatMap((host) => [...host.startup, ...host.shutdown]),
        bounds,
    )
    const waitsAndHost = mergeIntervals([...waits, ...hostTime], bounds)
    return {
        ...bounds,
        durationMs: totalTime([bounds]),
        hostMs: totalTime(hostTime),
        // A wait inside startup/shutdown is attributed to the host, not to the business case.
        observedWaitMs: totalTime(waitsAndHost) - totalTime(hostTime),
        observedIntervals: { waits, hostTime },
    }
}

export default class FunctionalTimingReporter implements Reporter {
    private readonly results: { test: TestCase; result: TestResult }[] = []
    private outputDir?: string
    private rootDir?: string

    printsToStdio(): boolean {
        return false
    }

    onBegin(config: FullConfig): void {
        this.outputDir = config.projects.find(({ metadata }) => metadata.functionalTiming === true)?.outputDir
        this.rootDir = config.rootDir
    }

    onTestEnd(test: TestCase, result: TestResult): void {
        this.results.push({ test, result })
    }

    onEnd(result: FullResult): void {
        if (!this.outputDir || !this.rootDir) return
        const outputDir = this.outputDir
        const rootDir = this.rootDir
        try {
            const warnings: string[] = []
            const hosts = readHosts(outputDir, warnings)
            const tests = this.results.map(({ test, result }) => ({
                id: test.id,
                project: test.parent.project()?.name,
                title: test.titlePath().slice(2),
                file: relative(rootDir, test.location.file),
                status: result.status,
                retry: result.retry,
                workerIndex: result.workerIndex,
                startAt: result.startTime.getTime(),
                runnerDurationMs: result.duration,
                teardown: result.steps
                    .filter(
                        ({ category, title, duration }) =>
                            category === "hook" && (title === "After Hooks" || title === "Worker Cleanup") && duration >= 0,
                    )
                    .map(stepInterval),
                body: summarizeBody(
                    result.steps,
                    hosts.filter((host) => host.workerIndex === result.workerIndex),
                ),
            }))
            const report = {
                runId: E2E_RUN_ID,
                status: result.status,
                runner: { startAt: result.startTime.getTime(), durationMs: result.duration },
                tests,
                hosts,
                warnings,
            }
            mkdirSync(outputDir, { recursive: true })
            writeFileSync(join(outputDir, "functional-timing.json"), `${JSON.stringify(report, null, 2)}\n`)
        } catch (error) {
            console.warn(`[E2E timing] Could not write the report: ${String(error)}`)
        }
    }
}

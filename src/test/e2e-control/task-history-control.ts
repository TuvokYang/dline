import { promises as fs } from "node:fs"
import * as path from "node:path"
import { monitorEventLoopDelay } from "node:perf_hooks"
import v8 from "node:v8"
import vm from "node:vm"
import chokidar, { type FSWatcher } from "chokidar"
import type { Controller } from "@/core/controller"
import { sendStatePatch, sendStateUpdate } from "@/core/controller/state/subscribeToState"
import type { ExtensionState } from "@/shared/ExtensionMessage"
import type { HistoryItem } from "@/shared/HistoryItem"
import { Logger } from "@/shared/services/Logger"
import type { OrganizationTransport } from "../e2e/fixtures/organization-transport"

const REQUEST_SUFFIX = ".request.json"
const RESPONSE_SUFFIX = ".response.json"

export interface RuntimeHealthSample {
    capturedAtMs: number
    eventLoopDelayMs: number
    samplingDurationMs: number
    heapUsedBytes: number
    heapTotalBytes: number
    rssBytes: number
    externalBytes: number
    arrayBuffersBytes: number
    uptimeSeconds: number
    cpuUserMicros: number
    cpuSystemMicros: number
    eventLoopMaxDelayMs: number
    controlTiming?: {
        sentAtMs: number
        detectedAtMs: number
        readAtMs: number
        readyAtMs: number
    }
}

type SurfaceReplayAction = "capture-task-surface" | "replay-task-patch-on-home" | "restore-home-surface"

export type TaskHistoryControlRequestInput =
    | { action: "update-and-flush"; item: HistoryItem }
    | { action: "runtime-health"; collectGarbage?: boolean }
    | { action: SurfaceReplayAction; expectedText?: string }
    | { action: "organization-start"; directory: string; endpoint: string }
    | { action: "organization-capture"; marker: string; privateMarker?: string }
    | { action: "organization-stop" }

export type TaskHistoryControlRequest = TaskHistoryControlRequestInput & { id: string; sentAtMs?: number }

export interface TaskHistoryControlResponse {
    id: string
    success: boolean
    updateDurationMs?: number
    runtimeHealth?: RuntimeHealthSample
    surfaceRevision?: number
    taskPhase?: string
    taskTextFound?: boolean
    error?: string
}

export interface TaskHistoryControlHandle {
    dispose(): Promise<void>
}

let forceGc: (() => void) | undefined

/**
 * Resolves a full-GC trigger inside the Extension Host. VS Code does not start
 * the host with --expose-gc, so the flag is enabled at runtime and `gc` is read
 * from a fresh context, which is the only place V8 installs it after startup.
 */
function resolveForceGc(): () => void {
    if (forceGc) return forceGc
    const exposed = (globalThis as { gc?: () => void }).gc
    if (exposed) {
        forceGc = exposed
        return forceGc
    }
    v8.setFlagsFromString("--expose-gc")
    forceGc = vm.runInNewContext("gc") as () => void
    return forceGc
}

/**
 * Collects garbage twice around a macrotask so weak callbacks and finalizers
 * scheduled by the first pass are released before the heap is sampled. This
 * separates retained memory from transient allocation that a peak sample sees.
 */
async function collectGarbage(): Promise<void> {
    const gc = resolveForceGc()
    gc()
    await new Promise<void>((resolve) => setImmediate(resolve))
    gc()
}

async function captureRuntimeHealth(
    delay: ReturnType<typeof monitorEventLoopDelay>,
    options: { collectGarbage?: boolean } = {},
): Promise<RuntimeHealthSample> {
    if (options.collectGarbage) await collectGarbage()
    const scheduledAt = performance.now()
    // Finish the scheduling measurement inside the callback, before collecting
    // process metrics: memoryUsage can itself be an expensive synchronous read.
    const eventLoopDelayMs = await new Promise<number>((resolve) =>
        setImmediate(() => resolve(Math.max(0, performance.now() - scheduledAt))),
    )
    const samplingAt = performance.now()
    const memory = process.memoryUsage()
    const cpu = process.cpuUsage()
    const eventLoopMaxDelayMs = delay.max / 1_000_000
    delay.reset()
    return {
        capturedAtMs: Date.now(),
        eventLoopDelayMs,
        samplingDurationMs: Math.max(0, performance.now() - samplingAt),
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal,
        rssBytes: memory.rss,
        externalBytes: memory.external,
        arrayBuffersBytes: memory.arrayBuffers,
        uptimeSeconds: process.uptime(),
        cpuUserMicros: cpu.user,
        cpuSystemMicros: cpu.system,
        eventLoopMaxDelayMs,
    }
}

/**
 * Starts an E2E-only filesystem control channel for TaskHistory operations.
 * Each VS Code instance receives a distinct directory, avoiding fixed-port
 * conflicts while still exercising the real Extension Host Controller.
 */
export async function startTaskHistoryControl(
    controller: Controller,
    controlDirectory: string,
): Promise<TaskHistoryControlHandle> {
    await fs.mkdir(controlDirectory, { recursive: true })
    let watcher: FSWatcher | undefined
    let disposed = false
    const processed = new Set<string>()
    let capturedTaskView: ExtensionState["taskViewState"]
    let replayHome: ExtensionState | undefined
    let organization: OrganizationTransport | undefined
    const delay = monitorEventLoopDelay({ resolution: 10 })
    delay.enable()

    const processRequest = async (requestPath: string): Promise<void> => {
        // The watcher reports every file in the directory, including the
        // responses written back here, so only requests are answered.
        if (!requestPath.endsWith(REQUEST_SUFFIX)) return
        if (disposed || processed.has(requestPath)) return
        processed.add(requestPath)
        const detectedAtMs = Date.now()
        let request: TaskHistoryControlRequest | undefined
        let response: TaskHistoryControlResponse
        try {
            request = JSON.parse(await fs.readFile(requestPath, "utf8")) as TaskHistoryControlRequest
            const readAtMs = Date.now()
            if (!request.id) throw new Error("Invalid TaskHistory E2E control request")
            switch (request.action) {
                case "update-and-flush": {
                    if (!request.item?.id) throw new Error("Invalid TaskHistory E2E control request")
                    const startedAt = performance.now()
                    await controller.updateTaskHistory(request.item)
                    const updateDurationMs = performance.now() - startedAt
                    await controller.stateManager.taskHistory.flush()
                    response = { id: request.id, success: true, updateDurationMs }
                    break
                }
                case "capture-task-surface": {
                    capturedTaskView = (await controller.getStateToPostToWebview()).taskViewState
                    if (!capturedTaskView) throw new Error("Surface replay requires an open test Task")
                    const expectedText = request.expectedText
                    response = {
                        id: request.id,
                        success: true,
                        taskPhase: controller.task?.state().flow.phase,
                        taskTextFound:
                            expectedText === undefined
                                ? undefined
                                : controller.task?.owners.messages.clineMessages.some((message) =>
                                      message.text?.includes(expectedText),
                                  ),
                    }
                    break
                }
                case "replay-task-patch-on-home": {
                    const home = await controller.getStateToPostToWebview()
                    if (!capturedTaskView || home.taskViewState || home.taskTitleMessage) {
                        throw new Error("Surface replay requires a captured test Task and a detached home")
                    }
                    // Freeze the exact serialized full snapshot; later builds may update shared projections.
                    replayHome = JSON.parse(JSON.stringify(home)) as ExtensionState
                    await sendStateUpdate(controller, replayHome, controller.getAccountUsage(), { immediate: true })
                    const { stateRevision } = await controller.getStateToPostToWebview()
                    await sendStatePatch(
                        controller,
                        { stateRevision, taskViewState: capturedTaskView },
                        controller.getAccountUsage(),
                    )
                    response = { id: request.id, success: true, surfaceRevision: stateRevision }
                    break
                }
                case "restore-home-surface": {
                    if (!replayHome) throw new Error("Surface replay has not started")
                    // Allocate a real revision so subsequent production publications remain newer.
                    const { stateRevision } = await controller.getStateToPostToWebview()
                    await sendStateUpdate(controller, { ...replayHome, stateRevision }, controller.getAccountUsage(), {
                        immediate: true,
                    })
                    response = { id: request.id, success: true, surfaceRevision: stateRevision }
                    break
                }
                case "runtime-health": {
                    const runtimeHealth = await captureRuntimeHealth(delay, { collectGarbage: request.collectGarbage === true })
                    runtimeHealth.controlTiming = {
                        sentAtMs: request.sentAtMs ?? detectedAtMs,
                        detectedAtMs,
                        readAtMs,
                        readyAtMs: Date.now(),
                    }
                    response = { id: request.id, success: true, runtimeHealth }
                    break
                }
                case "organization-start": {
                    await organization?.dispose()
                    const { createOrganizationTransport } = await import("../e2e/fixtures/organization-transport")
                    organization = await createOrganizationTransport(request.directory, request.endpoint)
                    response = { id: request.id, success: true }
                    break
                }
                case "organization-capture":
                    if (!organization) throw new Error("Organization transport E2E has not started")
                    organization.capture(request.marker, request.privateMarker)
                    response = { id: request.id, success: true }
                    break
                case "organization-stop":
                    await organization?.dispose()
                    organization = undefined
                    response = { id: request.id, success: true }
                    break
                default:
                    throw new Error("Invalid TaskHistory E2E control request")
            }
        } catch (error) {
            response = {
                id: request?.id ?? path.basename(requestPath),
                success: false,
                error: error instanceof Error ? (error.stack ?? error.message) : String(error),
            }
        }

        const responsePath = `${requestPath.slice(0, -REQUEST_SUFFIX.length)}${RESPONSE_SUFFIX}`
        await fs.writeFile(responsePath, `${JSON.stringify(response)}\n`, "utf8")
    }

    // Watch the directory rather than a glob: chokidar removed glob support in
    // v4, so a glob path is taken literally and never matches a real file,
    // leaving every request unanswered. `ignoreInitial: false` also delivers a
    // request that was written before the watcher started.
    watcher = chokidar.watch(controlDirectory, {
        depth: 0,
        ignoreInitial: false,
        awaitWriteFinish: { stabilityThreshold: 50, pollInterval: 10 },
    })
    watcher.on("add", (requestPath) => void processRequest(requestPath))
    watcher.on("error", (error) => Logger.error("[TaskHistoryE2EControl] Watcher error:", error))

    return {
        async dispose(): Promise<void> {
            if (disposed) return
            disposed = true
            delay.disable()
            await watcher?.close()
            await organization?.dispose()
        },
    }
}

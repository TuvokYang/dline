import { visibleStoppedReplyAt } from "../executors/compose/GenerationLoopRestore"
import { reconcilePreparedRound } from "../executors/compose/PreparedRoundRecovery"
import { settleRetainedQueueDeliveries } from "../executors/compose/RetainedQueueSettlement"
import {
    type Command,
    type HydrateForm,
    type HydrateInput,
    hydrate,
    type QueueSettlementEvidence,
    requiredPayloadRefs,
    type TaskState,
} from "../kernel"
import type { RuntimeDiagnosticSink, TaskRuntime } from "../runtime"
import { commandEffectKey } from "../runtime/DurableCommandOutbox"
import type { DurableTaskSnapshot, TaskPayloadStore, TaskViewPort } from "../stores"
import {
    createTaskExecutorAssembly,
    type TaskExecutionPorts,
    type TaskExecutorAssembly,
    type TaskPersistencePorts,
} from "./TaskExecutorAssembly"
import { openTaskPersistence, type TaskPersistenceAssembly } from "./TaskPersistenceAssembly"
import {
    TaskCheckpointRestoreSuspension,
    type TaskCheckpointRestoreSuspensionPort,
    type TaskInputPresentationPort,
    type TaskRetainedQueueSettlementPort,
    TaskShell,
} from "./TaskShell"

/**
 * Rebuild causes that describe a normal open rather than a fault.
 *
 * A task written by an older build, or seeded without runtime state, has no
 * snapshot yet; rebuilding it from its journal is the designed path, so it is
 * reported as an observation. Every other rebuild cause means durable state
 * was damaged and stays a failure.
 */
const EXPECTED_REBUILD_CAUSES: ReadonlySet<string> = new Set(["snapshot_missing"])

/** The chat row fields that decide whether a restored dialog can still be answered. */
export interface DialogAnchorRow {
    readonly type: string
    readonly interactionId?: string
    readonly partial?: boolean
}

export interface TaskExecutionFactoryContext {
    readonly initialState: TaskState
    readonly persistence: TaskPersistenceAssembly
}

export interface OpenTaskShellOptions {
    readonly taskId: string
    readonly openReason: HydrateInput["openReason"]
    readonly execution: TaskExecutionPorts | ((context: TaskExecutionFactoryContext) => TaskExecutionPorts)
    readonly taskView: TaskViewPort
    readonly diagnostics?: RuntimeDiagnosticSink
    readonly persistence?: TaskPersistenceAssembly
    /** Shows accepted submissions in chat; absent in headless assemblies. */
    readonly inputPresentation?: TaskInputPresentationPort
    readonly awayConfiguration?: { bind(runtime: TaskRuntime): void; reconcile(): Promise<void> }
    /**
     * Hold recovered commands until `TaskShell.open()`. Set when the opening window does not
     * own the task lock, so recovery cannot write the databases another window is writing.
     */
    readonly deferRestoredCommands?: boolean
    /**
     * The durable chat rows restored dialogs anchor to; absent in headless
     * assemblies, which have no chat to repair.
     */
    readonly readAnchorRows?: () => readonly DialogAnchorRow[]
    /** Resolve request-scoped approval evidence before hydration issues any dialog commands. */
    readonly restoreApprovals?: (state: TaskState) => Promise<TaskState>
}

/** An opened task; opening an existing task always succeeds, see `hydrate`. */
export interface OpenTaskShellResult {
    readonly kind: "ready"
    readonly form: HydrateForm
    readonly shell: TaskShell
    readonly checkpointRestore: TaskCheckpointRestoreSuspensionPort
    readonly runtime: TaskRuntime
    readonly assembly: TaskExecutorAssembly
    readonly payloads: TaskPayloadStore
    readonly diagnostics: readonly { readonly code: string; readonly message: string }[]
}

function mergeRestoredCommands(commands: readonly Command[]): readonly Command[] {
    const merged = new Map<string, Command>()
    for (const command of commands) merged.set(commandEffectKey(command), command)
    return [...merged.values()]
}

/**
 * Describe what recovery decided, so a task that reopens without offering a way
 * back in can be told apart from one that had nothing to replay.
 *
 * Every later symptom of a failed reopen — no dialog, a disabled composer, a
 * silent backend — looks identical from the outside. Only the hydrate outcome
 * distinguishes them, and it is otherwise never recorded.
 */
function describeHydrate(form: HydrateForm, state: TaskState, commands: readonly Command[]): string {
    const types = commands.map((command) => command.type)
    return [
        `form=${form}`,
        `flow=${state.flow.phase}`,
        `revision=${state.revision}`,
        `generation=${state.generation}`,
        `primary=${state.dialog.primary ? `${state.dialog.primary.kind}:${state.dialog.primary.status}` : "none"}`,
        // The anchor row is matched by this id, so a restored dialog that no row
        // carries is indistinguishable from a missing dialog without it.
        `primaryInteraction=${state.dialog.primary?.interactionId ?? "none"}`,
        `commands=${types.length === 0 ? "none" : types.join(",")}`,
    ].join(" ")
}

/**
 * The stored snapshot, or undefined when there is none or it cannot be read.
 *
 * An unreadable vault costs the in-flight state, not the task: hydrate rebuilds
 * it from the journal, so the failure is recorded instead of thrown.
 */
async function loadSnapshot(
    persistence: TaskPersistenceAssembly,
    taskId: string,
    diagnostics: RuntimeDiagnosticSink | undefined,
): Promise<DurableTaskSnapshot | undefined> {
    try {
        return await persistence.ports.vault.load(taskId)
    } catch (error) {
        diagnostics?.record({
            source: "hydrate",
            code: "snapshot_unreadable",
            message: error instanceof Error ? error.message : String(error),
            // A snapshot that exists but cannot be read is a fault, unlike one that
            // was never written; the rebuild that follows is the recovery from it.
            severity: "failure",
        })
        return undefined
    }
}

/** Payloads `state` needs that the store cannot provide; see `requiredPayloadRefs`. */
async function unavailablePayloads(payloads: TaskPayloadStore, state: TaskState | undefined): Promise<ReadonlySet<string>> {
    const unavailable = new Set<string>()
    if (!state) return unavailable
    for (const payloadRef of requiredPayloadRefs(state)) {
        try {
            await payloads.read(payloadRef)
        } catch {
            unavailable.add(payloadRef)
        }
    }
    return unavailable
}

/**
 * Waiting dialogs whose chat row the crash lost, tore, or duplicated.
 *
 * The interaction owner writes exactly one complete ask row per revealed
 * dialog, and the user answers through that row. Any other shape leaves the
 * dialog unanswerable, so hydrate has to reveal it again. Only the dialogs
 * hydrate restores commands for are inspected; see `initialCommands`.
 */
function unanchoredInteractions(state: TaskState | undefined, rows: readonly DialogAnchorRow[] | undefined): ReadonlySet<string> {
    const unanchored = new Set<string>()
    if (!state || !rows) return unanchored
    for (const interaction of [state.dialog.primary, ...Object.values(state.dialog.approvalsByBlock)]) {
        if (!interaction || (interaction.status !== "awaiting" && interaction.status !== "resolving")) continue
        const anchors = rows.filter((row) => row.type === "ask" && row.interactionId === interaction.interactionId)
        if (anchors.length !== 1 || anchors[0].partial) unanchored.add(interaction.interactionId)
    }
    return unanchored
}

function recordQueueSettlementFailures(
    failures: readonly { readonly deliveryId: string; readonly message: string }[],
    diagnostics: RuntimeDiagnosticSink | undefined,
    revision: number,
): void {
    for (const failure of failures) {
        diagnostics?.record({
            source: "hydrate",
            code: "retained_queue_settlement_failed",
            message: `${failure.deliveryId}: ${failure.message}`,
            severity: "failure",
            revision,
        })
    }
}

async function inspectQueueSettlements(
    state: Readonly<TaskState>,
    persistence: TaskPersistenceAssembly,
    diagnostics: RuntimeDiagnosticSink | undefined,
): Promise<readonly QueueSettlementEvidence[]> {
    const result = await settleRetainedQueueDeliveries(state, persistence.payloads, persistence.ports.journal)
    recordQueueSettlementFailures(result.failures, diagnostics, state.revision)
    return result.decisions
}

function createRuntimeQueueSettlement(
    runtime: TaskRuntime,
    persistence: TaskPersistenceAssembly,
    diagnostics: RuntimeDiagnosticSink | undefined,
    deferredRestore: boolean,
): TaskRetainedQueueSettlementPort {
    let restorePending = deferredRestore
    return {
        settle: async () => {
            let state = runtime.getState()
            // Termination seals this writer. Keep its checkpoint intact until a
            // later lock-owning opening hydrates it into a recoverable state.
            if (state.flow.phase === "terminated") return
            if (restorePending) {
                restorePending = false
                try {
                    state = (await persistence.ports.vault.load(state.taskId))?.state ?? state
                } catch (error) {
                    diagnostics?.record({
                        source: "hydrate",
                        code: "retained_queue_snapshot_unreadable",
                        message: error instanceof Error ? error.message : String(error),
                        severity: "failure",
                        revision: state.revision,
                    })
                    return
                }
            }
            if (state.flow.compose?.materialPlan) {
                await reconcilePreparedRound(runtime, state, persistence.payloads, persistence.ports.journal)
                state = runtime.getState()
            }
            const decisions = await inspectQueueSettlements(state, persistence, diagnostics)
            for (const decision of decisions) {
                const submitted = await runtime.submit({
                    type: "input_queue.delivery_reconciled",
                    generation: runtime.getState().generation,
                    deliveryId: decision.deliveryId,
                    outcome: decision.outcome,
                    journalWatermark: decision.journalWatermark,
                })
                if (submitted.kind === "rejected") {
                    diagnostics?.record({
                        source: "hydrate",
                        code: "retained_queue_settlement_rejected",
                        message: `${decision.deliveryId}: ${submitted.diagnostic.message}`,
                        severity: "failure",
                        revision: runtime.getState().revision,
                    })
                    continue
                }
                await submitted.receipt.durable
            }
        },
    }
}

export async function openTaskShell(options: OpenTaskShellOptions): Promise<OpenTaskShellResult> {
    const persistence = options.persistence ?? (await openTaskPersistence(options.taskId))
    const durable = await loadSnapshot(persistence, options.taskId, options.diagnostics)
    // A stop commits before its kernel event, so a crash in between leaves the conversation
    // showing a stop the snapshot never recorded. The snapshot may also hold an earlier stop,
    // so the newest visible one is read on every reopen and hydrate keeps the later position.
    // Only this restore path pays for the projection; an ordinary round never enters it.
    const journaledLoopStop = durable?.state ? await visibleStoppedReplyAt(persistence.ports.journal) : undefined
    const queueSettlements =
        durable?.state && !options.deferRestoredCommands
            ? await inspectQueueSettlements(durable.state, persistence, options.diagnostics)
            : []
    const snapshot = durable?.state
    const restored = hydrate({
        taskId: options.taskId,
        snapshot:
            snapshot?.taskId === options.taskId && snapshot.turn?.manualApprovalBlockIds?.length && options.restoreApprovals
                ? await options.restoreApprovals(snapshot)
                : snapshot,
        journalTail: persistence.ports.journal.watermark(),
        openReason: options.openReason,
        unavailablePayloads: await unavailablePayloads(persistence.payloads, durable?.state),
        queueSettlements,
        lastGenerationLoopAt: journaledLoopStop,
        unanchoredInteractionIds: unanchoredInteractions(durable?.state, options.readAnchorRows?.()),
    })

    const ports: TaskPersistencePorts = { ...persistence.ports, taskView: options.taskView }
    const execution =
        typeof options.execution === "function"
            ? options.execution({ initialState: restored.state, persistence })
            : options.execution
    // Commands stored with a discarded snapshot act on a state that no longer exists.
    const storedOutbox = restored.rebuilt ? [] : (durable?.outbox ?? [])
    const restoredOutbox = mergeRestoredCommands([...storedOutbox, ...restored.initialCommands])
    for (const diagnostic of restored.diagnostics) {
        options.diagnostics?.record({
            source: "hydrate",
            code: diagnostic.code,
            message: diagnostic.message,
            severity: restored.rebuilt && !EXPECTED_REBUILD_CAUSES.has(diagnostic.code) ? "failure" : "observation",
            revision: restored.state.revision,
        })
    }
    options.diagnostics?.record({
        source: "hydrate",
        code: "hydrated",
        severity: "observation",
        message: describeHydrate(restored.form, restored.state, restoredOutbox),
        revision: restored.state.revision,
    })
    const assembly = createTaskExecutorAssembly({
        taskId: options.taskId,
        initialState: restored.state,
        persistence: ports,
        execution,
        diagnostics: options.diagnostics,
        restoredOutbox,
        deferRestoredCommands: options.deferRestoredCommands,
        holdRestoredCommands: options.awayConfiguration !== undefined,
    })
    options.awayConfiguration?.bind(assembly.runtime)
    if (assembly.runtime.isWritable() && options.awayConfiguration) {
        await options.awayConfiguration.reconcile()
        // The production session releases the bootstrap barrier only after its receivers bind.
    }
    const retainedQueueSettlement = createRuntimeQueueSettlement(
        assembly.runtime,
        persistence,
        options.diagnostics,
        options.deferRestoredCommands === true,
    )
    const shell = new TaskShell(
        assembly.runtime,
        assembly.halt,
        options.inputPresentation,
        retainedQueueSettlement,
        options.awayConfiguration,
    )
    const checkpointRestore = new TaskCheckpointRestoreSuspension(assembly.runtime, retainedQueueSettlement)
    return {
        kind: "ready",
        form: restored.form,
        shell,
        checkpointRestore,
        runtime: assembly.runtime,
        assembly,
        payloads: persistence.payloads,
        diagnostics: restored.diagnostics,
    }
}

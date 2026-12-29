import { OrchestratorController } from "@core/orchestrator/OrchestratorController"
import type { StateManager } from "@core/storage/StateManager"
import type { PeerTaskSpawnPort } from "@core/task/executors/spawn/PeerTaskSpawnPort"
import type { ClineExtensionContext } from "@shared/cline/context"
import { spawnRuntimeSettings } from "../../state/taskRuntimeOverrides"

export interface ControllerTaskSpawnLauncherOptions {
    readonly context: ClineExtensionContext
    readonly parentTaskId: string
}

type SpawnInput = Parameters<PeerTaskSpawnPort["spawn"]>[0]

/** A manual switch affects one split binding, or both bindings in unified mode. */
function childBindings(state: StateManager, parentId: string, input: SpawnInput) {
    const split = input.overrides && state.getWorkspaceSettingsKey("planActSeparateModelsSetting")
    const parent = split ? state.resolveApiConfiguration(parentId).configuration : undefined
    const plan = input.mode === "act" ? parent : undefined
    const act = input.mode === "plan" ? parent : undefined
    return {
        planModeProfile: plan ? plan.planModeProfile : input.profile,
        planModeProfileId: plan ? plan.planModeProfileId : input.profileId,
        actModeProfile: act ? act.actModeProfile : input.profile,
        actModeProfileId: act ? act.actModeProfileId : input.profileId,
    }
}

/** Starts an admitted peer task owned by the host orchestrator. */
export class ControllerTaskSpawnLauncher implements PeerTaskSpawnPort {
    constructor(private readonly options: ControllerTaskSpawnLauncherOptions) {}

    async spawn(input: SpawnInput): Promise<{ readonly childTaskId: string }> {
        if (input.signal.aborted) throw input.signal.reason
        const { VscodeWebviewPanelProvider } = await import("@/hosts/vscode/VscodeWebviewPanelProvider")
        if (input.signal.aborted) throw input.signal.reason
        const panel = new VscodeWebviewPanelProvider(this.options.context, { deferController: false })
        let admitted = false
        try {
            const title = input.task.length > 16 ? input.task.substring(0, 16) : input.task
            await panel.createPanel(title)
            if (input.signal.aborted) throw input.signal.reason
            const childTaskId = await panel.controller.initTask(
                input.task,
                undefined,
                undefined,
                undefined,
                {
                    mode: input.mode,
                    ...childBindings(panel.controller.stateManager, this.options.parentTaskId, input),
                    ...spawnRuntimeSettings(input.mode, input.overrides),
                },
                {
                    ...(input.context ? { context: [input.context] } : {}),
                    taskKind: "spawned",
                    startInBackground: true,
                    beforeStart: async (initializedChildTaskId) => {
                        await panel.controller.stateManager.flushTaskSettings(initializedChildTaskId)
                        if (input.signal.aborted) throw input.signal.reason
                        OrchestratorController.getInstance().recordSpawn(this.options.parentTaskId, initializedChildTaskId)
                    },
                },
            )
            // initTask returning is the admission boundary: the peer task is already
            // registered and running, so a later source cancellation must not roll it back.
            admitted = true
            return { childTaskId }
        } finally {
            if (!admitted) await panel.dispose().catch(() => undefined)
        }
    }
}

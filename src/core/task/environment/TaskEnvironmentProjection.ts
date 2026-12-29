import path from "node:path"
import type { ApiHandler } from "@core/api"
import { getContextWindowInfo } from "@core/context/context-management/context-window-utils"
import type { FileContextTracker } from "@core/context/context-tracking/FileContextTracker"
import type { IgnoreController } from "@core/ignore/IgnoreController"
import { getPrompt } from "@core/prompts/i18n"
import { PromptProfile } from "@core/prompts/profiles/types"
import { formatResponse } from "@core/prompts/responses"
import type { PromptSettingsSnapshot } from "@core/prompts/system-prompt-cache/SystemPromptCacheService"
import {
    type BackgroundSubagentProvider,
    buildTaskBackgroundEnvironmentSection,
} from "@core/task/background/BackgroundContextInjector"
import { showContextUsage } from "@core/task/environment-context"
import type { FocusChainInstructionPort } from "@core/task/focus-chain"
import { getUncheckedFocusChainItemAtIndex } from "@core/task/focus-chain/file-utils"
import type { MessageStateHandler } from "@core/task/message-state"
import type { DefaultToolHandlerState } from "@core/task/tools/state/ToolHandlerState"
import { isMultiRootEnabled } from "@core/workspace/multi-root-utils"
import type { WorkspaceRootManager } from "@core/workspace/WorkspaceRootManager"
import type { TaskFileTracker } from "@integrations/checkpoints/TaskFileTracker"
import type { ITerminalManager } from "@integrations/terminal/types"
import { listTopLevelFilesSync } from "@services/glob/list-files"
import { type CommandLocation, VcsType } from "@shared/multi-root/types"
import { resolvePromptProfile } from "@shared/resolve-prompt-profile"
import { Logger } from "@shared/services/Logger"
import type { Mode } from "@shared/storage/types"
import { arePathsEqual, getDesktopDir } from "@utils/path"
import { filterExistingFiles } from "@utils/tabFiltering"
import type { CommandExecutor } from "@/integrations/terminal"
import type { StateManager } from "../../storage/StateManager"
import type { TaskEnvironmentHost } from "../composition/TaskSessionPorts"
import { readLatestContextTokens } from "./contextUsage"
import { describeDirectory, type EnvironmentFrame, EnvironmentManager } from "./EnvironmentManager"
import { formatMultiRootWorkingDirectoryHeader, formatWorkingDirectoryHeader } from "./working-directory-header"

interface EnvironmentIdentity {
    readonly taskId: string
    readonly cwd: string
}

interface EnvironmentWorkspace {
    readonly stateManager: StateManager
    readonly manager?: WorkspaceRootManager
    readonly ignoreController: IgnoreController
}

interface EnvironmentRuntime {
    readonly getApi: () => ApiHandler
    readonly getMode: () => Mode
    readonly getPhase: () => string
}

/** The handler-state fields the environment reads or resets per request. */
export type EnvironmentHandlerState = Pick<
    DefaultToolHandlerState,
    "didEditFile" | "currentFocusChainChecklist" | "currentInProgressItemIndex"
>

interface EnvironmentConversation {
    readonly messages: MessageStateHandler
    readonly taskState: EnvironmentHandlerState
    readonly focusChain?: FocusChainInstructionPort
}

interface EnvironmentExecution {
    readonly terminals: ITerminalManager
    readonly tools: BackgroundSubagentProvider
    readonly commands: CommandExecutor
}

interface EnvironmentTracking {
    readonly files: FileContextTracker
    readonly taskFiles: TaskFileTracker
}

export interface TaskEnvironmentProjectionOptions {
    readonly identity: EnvironmentIdentity
    readonly host: TaskEnvironmentHost
    readonly getPromptSettings: () => PromptSettingsSnapshot | undefined
    readonly workspace: EnvironmentWorkspace
    readonly runtime: EnvironmentRuntime
    readonly conversation: EnvironmentConversation
    readonly execution: EnvironmentExecution
    readonly tracking: EnvironmentTracking
}

export interface EnvironmentDetailsOptions {
    readonly location?: Readonly<CommandLocation>
    readonly contextLocation?: Readonly<CommandLocation>
    readonly preview?: boolean
    readonly requestId?: string
    readonly api?: ApiHandler
    readonly mode?: Mode
}

/** Builds environment details and owns the dynamic snapshots represented in the next request. */
export class TaskEnvironmentProjection {
    private readonly manager = new EnvironmentManager()

    constructor(private readonly options: TaskEnvironmentProjectionOptions) {}

    getActiveTaskSummary(): string {
        const messages = this.options.conversation.messages
        const taskMessage =
            typeof messages.getTaskTitleMessage === "function"
                ? messages.getTaskTitleMessage()
                : messages.clineMessages.find((message) => message.say === "task")
        return taskMessage?.text ?? ""
    }

    getActiveTaskPhase(): string {
        return this.options.runtime.getPhase()
    }

    getActiveTaskEditedFiles(): string[] {
        return this.options.tracking.taskFiles.getAllModifiedFiles()
    }

    reset() {
        this.manager.reset()
    }

    async build(includeFileDetails = false, profile?: PromptProfile, input: EnvironmentDetailsOptions = {}) {
        const { workspace, conversation, host, execution, tracking, runtime, identity } = this.options
        const interval = workspace.stateManager.getGlobalSettingsKey("environmentResetInterval")
        const frame = this.manager.begin(interval, input.requestId, input.preview)
        const location = input.location ?? { rootPath: identity.cwd }
        const cwd = location.worktree?.path ?? location.rootPath
        const api = input.api ?? runtime.getApi()
        const mode = input.mode ?? runtime.getMode()
        const [version, visible, tabs] = await Promise.all([
            host.getHostVersion(),
            host.getVisibleFiles().then((paths) => this.paths(paths, cwd)),
            host.getOpenTabs().then((paths) => this.paths(paths, cwd)),
            conversation.focusChain?.ready?.(),
        ])
        const platform = version.platform || "Unknown"
        frame.field("Dline Version", `# Dline Version\n${version.clineVersion || "unknown"}`)
        await this.workspaces(frame, location, input.contextLocation ?? { rootPath: identity.cwd })
        frame.items(`${platform} Visible Files`, visible, "(No visible files)")
        frame.items(`${platform} Open Tabs`, tabs, "(No open tabs)")
        const active =
            workspace.stateManager.getGlobalSettingsKey("showActiveTasksInEnvDetails") !== false
                ? host.captureActiveTasks({ currentCwd: cwd, excludeTaskId: identity.taskId })
                : undefined
        frame.items("Active Tasks", active?.entries ?? [])
        frame.items(
            "Actively Running Terminals",
            execution.terminals.getTerminals(true).map((terminal) => ({
                id: String(terminal.id),
                text: `- ${terminal.id}: running - \`${terminal.lastCommand}\``,
            })),
        )
        const background = buildTaskBackgroundEnvironmentSection(execution.tools, execution.commands)
        frame.items("Background Subagents", background.agents)
        frame.items("Background Commands", background.commands)
        const modified = tracking.files.peekRecentlyModifiedFiles()
        if (modified.files.length) {
            frame.event(`${getPrompt("runtimeEnvironment", "recentEdits")}\n${modified.files.join("\n")}`)
        }
        frame.field("Current Time", currentTimeSection())
        frame.field("Workspace Recovery", this.workspaceRecoverySection())
        if (includeFileDetails && frame.full) {
            // Selecting a linked directory never grants an implicit directory scan.
            if (!location.worktree) frame.event(await this.fileDetailsSection(cwd))
            else frame.event(await this.workspaceConfigurationSection())
        }
        frame.field("Context Window Usage", this.contextUsageSection(api))
        frame.field("Current Mode", this.modeSection(mode))
        frame.settings(this.options.getPromptSettings())
        const reminder = this.focusChainSection(frame, api, mode, profile)
        const snapshot = frame.finish(() => {
            conversation.taskState.didEditFile = false
            conversation.focusChain?.beginRequest(input.requestId)
            if (reminder && conversation.focusChain?.project({ mode, preview: true }) === reminder) {
                conversation.focusChain.project({ mode })
            }
            tracking.files.acknowledgeRecentlyModifiedFiles(modified)
            execution.commands.markBackgroundCommandOutputSent(background.commandLineCounts)
            active?.acknowledge()
        })
        return { ...snapshot, reminder: reminder?.trim() || undefined }
    }

    private async paths(raw: readonly string[], cwd: string) {
        const existing = await filterExistingFiles([...raw])
        return this.options.workspace.ignoreController.filterPaths(existing).map((file) => {
            const relative = path.relative(cwd, file).toPosix()
            return { id: relative, text: relative }
        })
    }

    private async workspaces(frame: EnvironmentFrame, location: CommandLocation, context: CommandLocation) {
        const { workspace, host } = this.options
        const roots = workspace.manager?.getRoots() ?? []
        frame.field("directory", describeDirectory(location), describeDirectory(context))
        if (isMultiRootEnabled(workspace.stateManager) && roots.length > 1) {
            frame.items(
                "Workspace Roots",
                roots.map((root) => ({
                    id: root.path,
                    text: `- ${root.name || path.basename(root.path)}: ${root.path} (${root.vcs})`,
                })),
            )
        }
        const git = roots.filter((root) => root.vcs === VcsType.Git)
        const trees = await Promise.all(git.map((root) => host.getWorktrees?.(root.path)))
        for (const [index, root] of git.entries()) {
            const title = `${getPrompt("runtimeEnvironment", "worktrees")} (${root.path})`
            const list = trees[index]
            if (!list) {
                frame.retain(title)
                continue
            }
            frame.items(
                title,
                list.map((tree) => ({
                    id: tree.path,
                    text: `- ${tree.path}${tree.branch ? `: ${tree.branch}` : ""}${tree.commit ? ` (${tree.commit})` : ""}`,
                })),
            )
        }
    }

    private workspaceRecoverySection(): string {
        const enabled = this.options.workspace.stateManager.getGlobalSettingsKey("enableCheckpointsSetting") !== false
        return `\n\n# Workspace Recovery\nCheckpoints: ${enabled ? "enabled" : "disabled"}`
    }

    private async fileDetailsSection(cwd: string): Promise<string> {
        let details = this.formatFileDetailsHeader(cwd)
        if (arePathsEqual(cwd, getDesktopDir())) {
            details += "(Desktop files not shown automatically. Use list_files to explore if needed.)"
        } else {
            const startedAt = performance.now()
            if (Logger.isDebugEnabled()) {
                Logger.debug(`[EnvironmentPerf] phase=file_list_start taskId=${this.options.identity.taskId}`)
            }
            // The request-critical environment needs a bounded workspace overview,
            // not a deep traversal. Recursive discovery can monopolize filesystem
            // work long after a timeout; the model can request it explicitly with
            // list_files when the task actually needs that detail.
            const [fileInfos, didHitLimit] = listTopLevelFilesSync(cwd, 200)
            if (Logger.isDebugEnabled()) {
                Logger.debug(
                    `[EnvironmentPerf] phase=file_list_complete taskId=${this.options.identity.taskId} durationMs=${Math.round(performance.now() - startedAt)} files=${fileInfos.length} hitLimit=${didHitLimit}`,
                )
            }
            details += formatResponse.formatFilesList(cwd, fileInfos, didHitLimit, this.options.workspace.ignoreController)
        }
        return details + (await this.workspaceConfigurationSection())
    }

    /**
     * Workspace roots with their VCS identity (remote, latest commit), so the
     * agent knows which repository and revision it works in. Only requests that
     * carry file details include it; a failing VCS probe must not fail the request.
     */
    private async workspaceConfigurationSection(): Promise<string> {
        try {
            const workspacesJson = await this.options.workspace.manager?.buildWorkspacesJson()
            return workspacesJson ? `\n\n# Workspace Configuration\n${workspacesJson}` : ""
        } catch (error) {
            Logger.warn(
                `[TaskEnvironmentProjection] ${this.options.identity.taskId}: workspace configuration unavailable: ${error instanceof Error ? error.message : String(error)}`,
            )
            return ""
        }
    }

    private formatFileDetailsHeader(cwd: string): string {
        const roots = this.options.workspace.manager?.getRoots() ?? []
        if (isMultiRootEnabled(this.options.workspace.stateManager) && roots.length > 1) {
            return formatMultiRootWorkingDirectoryHeader(roots.find((root) => root.path === cwd)?.name ?? path.basename(cwd))
        }
        return formatWorkingDirectoryHeader(cwd.toPosix())
    }

    private contextUsageSection(api: ApiHandler): string {
        const { contextWindow } = getContextWindowInfo(api)
        const used = readLatestContextTokens(this.options.conversation.messages.clineMessages)
        if (!showContextUsage({ contextWindow, lastApiReqTotalTokens: used, modelId: api.getModel().id })) return ""
        let section = `\n\n# Context Window Usage\n${used.toLocaleString()} / ${(contextWindow / 1000).toLocaleString()}K tokens used (${Math.round((used / contextWindow) * 100)}%)`
        if (this.options.workspace.stateManager.getGlobalSettingsKey("useAutoCondense")) {
            section += "\n\nAuto-Compact is enabled. Context will be automatically compacted as needed."
        }
        return section
    }

    private modeSection(mode: Mode): string {
        return mode === "plan"
            ? `\n\n# Current Mode\nPLAN MODE\n${formatResponse.planModeInstructions()}`
            : "\n\n# Current Mode\nACT MODE"
    }

    private focusChainSection(frame: EnvironmentFrame, api: ApiHandler, mode: Mode, requested?: PromptProfile) {
        const settings = this.options.workspace.stateManager.getGlobalSettingsKey("focusChainSettings")
        const profile =
            requested ??
            resolvePromptProfile({ modelId: api.getModel().id, contextWindow: api.getModel().info.capabilities?.contextWindow })
        const taskState = this.options.conversation.taskState
        if (profile !== PromptProfile.Standard || !settings?.enabled) return ""
        const checklist = taskState.currentFocusChainChecklist
        if (checklist) {
            const lines = checklist.split("\n").filter(Boolean)
            const entries = lines.map((text, index) => ({ id: String(index + 1), text }))
            const current = getUncheckedFocusChainItemAtIndex(checklist, taskState.currentInProgressItemIndex)
            if (current) entries.push({ id: "CURRENT", text: `CURRENT:\n${current}` })
            frame.items("task_progress", entries)
        }
        return this.options.conversation.focusChain?.project({ mode, preview: true, nextRequest: true })
    }
}

function currentTimeSection(): string {
    const now = new Date()
    const formatter = new Intl.DateTimeFormat(undefined, {
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
        hour12: true,
    })
    const timeZone = formatter.resolvedOptions().timeZone
    const offset = -now.getTimezoneOffset() / 60
    return `\n\n# Current Time\n${formatter.format(now)} (${timeZone}, UTC${offset >= 0 ? "+" : ""}${offset}:00)`
}

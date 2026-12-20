import path from "node:path"
import type { CapabilitySourceSnapshot } from "@core/prompts/capabilities/CapabilitiesAggregator"
import type { PromptInputFileChange } from "@core/prompts/system-prompt-cache/PromptInputFileWatcher"
import {
    getWorkspacePromptInputWatcherRegistry,
    type PromptInputWatcherSubscription,
} from "@core/prompts/system-prompt-cache/WorkspacePromptInputWatcherRegistry"
import {
    GlobalFileNames,
    getDlineDocumentsPathSync,
    getSkillsDirectoriesForScan,
    getSubagentsScanDirectories,
    getWorkflowsScanDirectories,
} from "@core/storage/disk"
import {
    type SubagentCapabilityCatalog,
    serverInfo,
    subagentDirectory,
} from "@core/task/tools/subagent/SubagentCapabilitySelection"
import type { ExtensionState } from "@shared/ExtensionMessage"
import type { HooksToggles, ToolGroup } from "@shared/proto/dline/file"
import { Logger } from "@shared/services/Logger"
import { type PathWatcher, watchPaths } from "@/services/file-watch/watchPaths"
import { getDesktopDir } from "@/utils/path"
import type { Controller } from "../index"
import { publishInputSemanticCatalog } from "../slash/subscribeToInputSemanticCatalog"
import { readDiscoveredToggles } from "./capability-discovery-cache"
import { indexSources, presentSkills, presentSubagents, workspaceSources } from "./capability-sources"
import { getAvailableTools } from "./getAvailableTools"
import { presentCandidates } from "./getSubagentCapabilities"
import { refreshHooks } from "./refreshHooks"
import { prepareRules } from "./refreshRules"
import { CONFIG_RELATIVE_PATH, ShellDocuments } from "./shellEnvironmentConfig"

type Section = "rules" | "sources" | "hooks" | "shell"

/** One controller's display view. File contents are shared by workspace; choices never are. */
export class CapabilityPanel {
    readonly shell = new ShellDocuments()
    private prompts?: PromptInputWatcherSubscription
    private hookWatch?: PathWatcher
    private shellWatch?: PathWatcher
    private hooks?: HooksToggles
    private tools?: ToolGroup[]
    private candidates?: SubagentCapabilityCatalog
    private sources?: CapabilitySourceSnapshot
    private remote?: object
    private revision = 0
    private shellRevision = 0
    private disposed = false
    private pending = new Set<Section>()
    private updating?: Promise<void>
    private readonly cwd: string

    constructor(
        private readonly controller: Controller,
        private readonly roots: string[],
        primary?: string,
    ) {
        this.cwd = primary ?? roots[0] ?? getDesktopDir()
    }

    start() {
        void this.watch().catch((error) => Logger.error("[CapabilityPanel] Watch setup failed", error))
        for (const root of this.roots) this.warmShell(root)
        this.schedule("sources", "rules", "hooks")
    }

    async readSources() {
        if (this.updating) await this.updating
        return this.sources
    }

    snapshot(): ExtensionState["capabilityFiles"] {
        const sources = this.sources
        if (!sources) return undefined
        if (this.remote !== this.controller.stateManager.getRemoteConfigSettings()) this.schedule("sources")
        return {
            ...presentSkills(this.controller, sources),
            ...presentSubagents(this.controller, sources),
            hooks: this.hooks,
            tools: this.tools,
            candidates:
                this.candidates &&
                presentCandidates({
                    ...this.candidates,
                    mcp: this.controller.mcpHub.getAllServersForOwner(this.controller.mcpOwnerId).map(serverInfo),
                }),
            revision: this.revision,
            shellRevision: this.shellRevision,
        }
    }

    private warmShell(root: string) {
        void this.shell.read(root).catch(() => Logger.warn("[CapabilityPanel] Shell configuration unavailable"))
    }

    private watchShell() {
        if (!this.roots.length) return
        const profiles = new Map(this.roots.map((root) => [path.resolve(root, CONFIG_RELATIVE_PATH), root]))
        // A missing file below a missing directory cannot anchor the filesystem watcher.
        // Start at the workspace, pruning everything except the path to the shell config.
        const allowed = new Set<string>()
        for (const [file, root] of profiles) {
            allowed.add(path.resolve(root))
            allowed.add(path.dirname(file))
            allowed.add(file)
        }
        const changed = (file: string) => {
            const root = profiles.get(path.resolve(file))
            if (!root || this.disposed) return
            this.shell.invalidate(root)
            this.warmShell(root)
            this.schedule("shell")
        }
        this.shellWatch = watchPaths(this.roots, {
            ignoreInitial: true,
            atomic: true,
            ignored: (file) => !allowed.has(path.resolve(file)),
            awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 25 },
        })
            .on("error", (error) => Logger.error("[CapabilityPanel] Environment watch failed", error))
            .on("add", changed)
            .on("change", changed)
            .on("unlink", changed)
    }

    private async watch() {
        this.watchShell()
        const global = getDlineDocumentsPathSync()
        const hooks = [path.join(global, "hooks"), ...this.roots.map((root) => path.join(root, GlobalFileNames.hooksDir))]
        const changed = () => this.schedule("hooks")
        this.hookWatch = watchPaths(hooks, { ignoreInitial: true, atomic: true })
            .on("error", (error) => Logger.error("[CapabilityPanel] Hook watch failed", error))
            .on("add", changed)
            .on("change", changed)
            .on("unlink", changed)
            .on("addDir", changed)
            .on("unlinkDir", changed)
        const paths = (directories: ReturnType<typeof getSkillsDirectoriesForScan>) =>
            directories.filter((dir) => this.roots.length || dir.source === "global").map((dir) => dir.path)
        const watcher = await getWorkspacePromptInputWatcherRegistry().subscribe({
            cwd: this.cwd,
            globalRulesDirectory: path.join(global, "rules"),
            workflowDirectories: paths(getWorkflowsScanDirectories(this.cwd)),
            skillDirectories: paths(getSkillsDirectoriesForScan(this.cwd)),
            subagentDirectories: paths(getSubagentsScanDirectories(this.cwd)),
            invalidate: (change) => this.changed(change),
        })
        if (this.disposed) await watcher.dispose()
        else this.prompts = watcher
    }

    private changed(change: PromptInputFileChange) {
        if (this.disposed || change.kind === "scoped_agents") return
        if (change.kind === "rule") return this.schedule("rules")
        this.schedule("sources")
    }

    private schedule(...sections: Section[]) {
        if (this.disposed) return
        for (const section of sections) this.pending.add(section)
        if (this.updating) return
        this.updating = this.refresh()
            .catch((error) => Logger.error("[CapabilityPanel] Could not prepare capabilities", error))
            .finally(() => {
                this.updating = undefined
                if (this.disposed) return
                if (this.pending.size) return this.schedule()
                void this.publish().catch((error) => Logger.error("[CapabilityPanel] Could not publish capabilities", error))
            })
    }

    private async refresh() {
        while (this.pending.size && !this.disposed) {
            const batch = this.pending
            this.pending = new Set()
            if (batch.has("shell")) this.shellRevision++
            const results = await Promise.allSettled([
                batch.has("rules") && prepareRules(this.controller, this.cwd),
                batch.has("sources") && this.refreshSources(),
                batch.has("hooks") && refreshHooks(this.controller).then((hooks) => (this.hooks = hooks)),
            ])
            for (const result of results) {
                if (result.status === "rejected") Logger.error("[CapabilityPanel] Failed to refresh section", result.reason)
            }
            if (batch.has("sources") || batch.has("rules")) {
                this.revision++
                await this.prepareCandidates()
            }
        }
    }

    private async prepareCandidates() {
        const files = this.sources
        this.candidates = undefined
        if (this.disposed || !files?.subagents.some((item) => item.path)) return
        this.tools ??= (await getAvailableTools(this.controller)).groups
        this.candidates = await subagentDirectory(
            {
                cwd: this.cwd,
                services: { stateManager: this.controller.stateManager, mcpHub: this.controller.mcpHub },
                // MCP availability is owner-specific and changes independently of the disk catalog.
                getMcpServersForOwner: () => [],
            },
            {
                files,
                global: Object.keys(readDiscoveredToggles(this.controller, "rules", "global")),
                workspace: Object.keys(readDiscoveredToggles(this.controller, "rules")),
            },
        )
    }

    private async refreshSources() {
        const remote = this.controller.stateManager.getRemoteConfigSettings()
        const { sources } = await workspaceSources(this.controller)
        if (this.disposed || this.pending.has("sources")) return
        this.remote = remote
        for (const kind of ["skills", "workflows", "subagents"] as const) indexSources(this.controller, sources, kind)
        this.sources = sources
    }

    preferencesChanged() {
        if (!this.disposed) void this.publish().catch((error) => Logger.warn("[CapabilityPanel] Delivery failed", error))
    }

    acceptHooks(hooks: HooksToggles) {
        this.hooks = hooks
        if (!this.disposed) {
            void this.controller
                .postStateToWebview()
                .catch((error) => Logger.warn("[CapabilityPanel] Hook delivery failed", error))
        }
    }

    private async publish() {
        await Promise.all([this.controller.postStateToWebview(), publishInputSemanticCatalog(this.controller)])
    }

    async dispose() {
        this.disposed = true
        this.pending.clear()
        await Promise.all([this.prompts?.dispose(), this.hookWatch?.close(), this.shellWatch?.close()])
    }
}

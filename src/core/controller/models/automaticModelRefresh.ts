import { readApiProfiles } from "@core/controller/file/getApiProfiles"
import { resolveProfileReference } from "@core/profiles/profile-binding"
import { MODEL_LIST_TTL_MS } from "@shared/providers/model-list-ttl"
import { Logger } from "@shared/services/Logger"
import type { Controller } from ".."
import { refreshOpenRouterModels } from "./refreshOpenRouterModels"
import { refreshVercelAiGatewayModels } from "./refreshVercelAiGatewayModels"

export type AutomaticModelProvider = "openrouter" | "vercel-ai-gateway"

/** Resolve only this panel's opening, never StateManager's shared active-task cursor or the welcome-screen Profile. */
export function resolveAutomaticModelProvider(controller: Controller): AutomaticModelProvider | undefined {
    if (!controller.isUiAttached()) return undefined
    const taskId = controller.getCurrentTaskId()
    if (!taskId) return undefined
    try {
        const configuration = controller.stateManager.resolveApiConfiguration(taskId).configuration
        const settings = controller.task?.taskId === taskId ? controller.task.owners.settings : undefined
        const mode = settings?.mode ?? controller.stateManager.getSettingsKeyForTask("mode", taskId)
        const reference =
            mode === "plan"
                ? (settings?.planModeProfileId ??
                  configuration.planModeProfileId ??
                  settings?.planModeProfile ??
                  configuration.planModeProfile)
                : (settings?.actModeProfileId ??
                  configuration.actModeProfileId ??
                  settings?.actModeProfile ??
                  configuration.actModeProfile)
        const resolved = resolveProfileReference(readApiProfiles(), reference)
        if (resolved.status !== "resolved" || resolved.profile.enabled === false) return undefined
        const provider = resolved.profile.provider
        return provider === "openrouter" || provider === "vercel-ai-gateway" ? provider : undefined
    } catch {
        // A partially opened/closed task or unavailable Profile is not permission to refresh a global provider.
        return undefined
    }
}

/**
 * One lifecycle-owned timer per panel. Remote discovery owns the shared listing
 * TTL, disk cache and in-flight deduplication, including explicit user refreshes.
 * An already-started shared request may finish after a switch; it must not be
 * cancelled by one panel while another panel (or a manual refresh) still needs it.
 */
export class AutomaticModelRefresh {
    private provider?: AutomaticModelProvider
    private timer?: ReturnType<typeof setTimeout>

    constructor(
        private readonly resolveProvider: () => AutomaticModelProvider | undefined,
        private readonly refresh: (provider: AutomaticModelProvider) => Promise<unknown>,
    ) {}

    sync(): void {
        const provider = this.resolveProvider()
        if (provider === this.provider) return
        this.stop()
        this.provider = provider
        if (provider) this.schedule(provider)
    }

    stop(): void {
        if (this.timer !== undefined) clearTimeout(this.timer)
        this.timer = undefined
        this.provider = undefined
    }

    private schedule(provider: AutomaticModelProvider): void {
        this.timer = setTimeout(() => {
            this.timer = undefined
            if (this.resolveProvider() !== provider) {
                this.sync()
                return
            }
            this.schedule(provider)
        }, MODEL_LIST_TTL_MS)
        this.timer.unref?.()
        // Defer until the state-publication stack unwinds, and recheck before any I/O.
        void Promise.resolve()
            .then(async () => {
                if (this.provider === provider && this.resolveProvider() === provider) await this.refresh(provider)
            })
            .catch((error: unknown) => Logger.warn(`[${provider}] Automatic model refresh failed:`, error))
    }
}

const refreshers = new WeakMap<Controller, AutomaticModelRefresh>()

/** State publications reconcile task/provider switches without adding task-execution hooks. */
export function syncAutomaticModelRefresh(controller: Controller): void {
    let refresher = refreshers.get(controller)
    if (!refresher) {
        refresher = new AutomaticModelRefresh(
            () => resolveAutomaticModelProvider(controller),
            (provider) =>
                provider === "openrouter" ? refreshOpenRouterModels(controller) : refreshVercelAiGatewayModels(controller),
        )
        refreshers.set(controller, refresher)
    }
    refresher.sync()
}

export function stopAutomaticModelRefresh(controller: Controller): void {
    refreshers.get(controller)?.stop()
    refreshers.delete(controller)
}

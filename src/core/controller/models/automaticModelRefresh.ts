import { readApiProfiles } from "@core/controller/file/getApiProfiles"
import { listingCacheKey } from "@core/model-registry/remote/listing-cache"
import { getModelSource } from "@core/model-registry/remote/vendors"
import { resolveProfileReference } from "@core/profiles/profile-binding"
import type { ExtensionState } from "@shared/ExtensionMessage"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { MODEL_LIST_TTL_MS } from "@shared/providers/model-list-ttl"
import { resolveProfileCatalogKey } from "@shared/providers/profile-model-info"
import { Logger } from "@shared/services/Logger"
import type { Controller } from ".."
import { attachModelPanel, detachModelPanel, refreshProfileListing } from "./profile-refresh"
import { refreshOpenRouterModels } from "./refreshOpenRouterModels"
import { refreshVercelAiGatewayModels } from "./refreshVercelAiGatewayModels"

export type AutomaticModelProvider = "openrouter" | "vercel-ai-gateway" | `profile:${string}`

type Binding = Pick<ExtensionState, "apiConfiguration" | "mode" | "taskLockStatus" | "welcomeViewCompleted">

function connectionKey(profile: ApiProfile): AutomaticModelProvider {
    const catalogKey = resolveProfileCatalogKey(profile)
    const key = listingCacheKey({ catalogKey, profileId: profile.id, baseUrl: profile.baseUrl, apiKey: profile.apiKey })
    return `profile:${key}:${profile.imageSource}`
}

/** Use the committed binding already resolved by this Controller, never the editor's optimistic draft. */
function modelBinding(controller: Controller, state: Binding) {
    if (!controller.isUiAttached() || state.taskLockStatus?.isLocked) return undefined
    if (!controller.getCurrentTaskId() && !state.welcomeViewCompleted) return undefined
    const config = state.apiConfiguration
    const ref = state.mode === "plan" ? config?.planModeProfileId : config?.actModeProfileId
    const legacy = state.mode === "plan" ? config?.planModeProfile : config?.actModeProfile
    if (!ref && !legacy) return undefined
    const binding = resolveProfileReference(readApiProfiles(), ref || legacy)
    if (binding.status !== "resolved" || (ref && binding.profileId !== ref)) return undefined
    const profile = binding.profile
    if (!profile.enabled || !profile.provider) return undefined
    const catalogKey = resolveProfileCatalogKey(profile)
    const source = getModelSource(catalogKey)
    if (!source || (source.requiresApiKey && !profile.apiKey)) return undefined
    // These adapters require a dedicated authenticated action, not a speculative CLI or deployment probe.
    if (["antigravity", "sapaicore", "oca", "claude-code"].includes(profile.provider)) return undefined
    if (profile.provider === "openai" && !profile.apiKey && !profile.baseUrl) return undefined
    return { profileId: profile.id, key: connectionKey(profile) }
}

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
    private generation = 0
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
        this.generation++
        if (this.timer !== undefined) clearTimeout(this.timer)
        this.timer = undefined
        this.provider = undefined
    }

    private schedule(provider: AutomaticModelProvider): void {
        const scheduleNext = (delay: number) => {
            this.timer = setTimeout(() => {
                this.timer = undefined
                if (this.resolveProvider() !== provider) return this.sync()
                this.schedule(provider)
            }, delay)
            this.timer.unref?.()
        }
        // Defer until state publication unwinds. A switched or detached panel owns no follow-up timer.
        const generation = ++this.generation
        void Promise.resolve()
            .then(async () => {
                if (generation !== this.generation || this.resolveProvider() !== provider) return undefined
                return this.refresh(provider)
            })
            .catch(() => Logger.warn("[ModelDiscovery] Automatic model refresh failed"))
            .then((expires) => {
                if (generation !== this.generation || this.provider !== provider) return
                const remaining = typeof expires === "number" ? expires - Date.now() : 0
                scheduleNext(remaining > 0 ? Math.min(remaining, MODEL_LIST_TTL_MS) : MODEL_LIST_TTL_MS)
            })
    }
}

interface PanelRefresh {
    scheduler: AutomaticModelRefresh
    binding?: ReturnType<typeof modelBinding>
    confirmed: boolean
}
const refreshers = new WeakMap<Controller, PanelRefresh>()

/** State publication identifies a binding. It never forces an update of an unchanged connection. */
export function syncAutomaticModelRefresh(controller: Controller, state?: Binding): void {
    if (!controller.isUiAttached()) {
        stopAutomaticModelRefresh(controller)
        return
    }
    attachModelPanel(controller)
    let panel = refreshers.get(controller)
    if (!panel) {
        const scheduler = new AutomaticModelRefresh(
            () => {
                const current = refreshers.get(controller)
                if (!controller.isUiAttached()) return undefined
                return current?.confirmed ? current.binding?.key : resolveAutomaticModelProvider(controller)
            },
            async (provider) => {
                if (provider === "openrouter") return refreshOpenRouterModels(controller)
                if (provider === "vercel-ai-gateway") return refreshVercelAiGatewayModels(controller)
                const target = refreshers.get(controller)?.binding
                if (!target || target.key !== provider) return undefined
                let expires: number | undefined
                await refreshProfileListing(controller, target.profileId, false, {
                    current: (profile) =>
                        controller.isUiAttached() &&
                        refreshers.get(controller)?.binding?.key === provider &&
                        connectionKey(profile) === provider,
                    expires: (time) => {
                        expires = Math.min(time, expires ?? time)
                    },
                })
                return expires
            },
        )
        panel = { scheduler, confirmed: false }
        refreshers.set(controller, panel)
    }
    panel.confirmed = state !== undefined
    panel.binding = state && modelBinding(controller, state)
    panel.scheduler.sync()
}

export function invalidateModelAccount(controller: Controller, profileId: string): void {
    const panel = refreshers.get(controller)
    if (panel?.binding?.profileId === profileId) panel.scheduler.stop()
    if (controller.isUiAttached()) void controller.postStateToWebview().catch(() => Logger.warn("Model account update failed"))
}

export function stopAutomaticModelRefresh(controller: Controller): void {
    detachModelPanel(controller)
    refreshers.get(controller)?.scheduler.stop()
    refreshers.delete(controller)
}

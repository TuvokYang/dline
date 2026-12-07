import { createHash } from "node:crypto"
import type { AccountUsage, ApiHandler } from "@core/api"
import { openAiCodexOAuthManager } from "@integrations/openai-codex/oauth"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { Logger } from "@shared/services/Logger"
import { type AccountUsageCoordinator, accountUsageCoordinator } from "./AccountUsageCoordinator"
import { allowsAccountUsagePolling, decorateProviderAccountUsage } from "./provider-usage"

export function buildAccountUsageProfileKey(profile: ApiProfile, credentialRevision = 0): string {
    const profileSignature = createHash("sha256").update(JSON.stringify(profile)).digest("hex")
    return `${profile.id}:${profileSignature}:${credentialRevision}`
}

export type WorkspaceAccountUsageHandler = Pick<ApiHandler, "getAccountUsage" | "supportsAccountUsagePolling" | "abort">

export interface WorkspaceAccountUsageTarget {
    readonly profile: ApiProfile
    readonly profileKey: string
    readonly buildHandler: () => WorkspaceAccountUsageHandler
}

export interface WorkspaceAccountUsageSubscriber {
    readonly resolveTarget: () => WorkspaceAccountUsageTarget | undefined
    readonly onUsage: (usage: AccountUsage | undefined, profileKey: string | undefined) => void | Promise<void>
}

interface SubscriberState {
    readonly id: string
    readonly subscriber: WorkspaceAccountUsageSubscriber
    visible: boolean
    profileKey: string | undefined
    publishedProfileKey: string | undefined
    publishedUsageSignature: string | undefined
    hasPublished: boolean
}

interface ProfileUsageSlot {
    readonly profileKey: string
    readonly profileId: string
    readonly providerId: string
    target: WorkspaceAccountUsageTarget
    usage: AccountUsage | undefined
    hasReading: boolean
    fetchedAt: number
    supportsUsage: boolean | undefined
    pollingAllowed: boolean | undefined
    singleReadCompleted: boolean
    /** Why the latest read failed; cleared by the next successful read. */
    lastError: string | undefined
    /** When the latest attempt started; `0` before any attempt. */
    lastAttemptAt: number
    /** Consecutive failed reads, which select the retry delay. */
    failures: number
    inFlight: Promise<void> | undefined
    activeHandler: WorkspaceAccountUsageHandler | undefined
    timer: NodeJS.Timeout | undefined
    explicitRefreshCount: number
    generation: number
}

function createProfileUsageSlot(target: WorkspaceAccountUsageTarget): ProfileUsageSlot {
    return {
        profileKey: target.profileKey,
        profileId: target.profile.id,
        providerId: target.profile.provider,
        target,
        usage: undefined,
        hasReading: false,
        fetchedAt: 0,
        supportsUsage: undefined,
        pollingAllowed: undefined,
        singleReadCompleted: false,
        lastError: undefined,
        lastAttemptAt: 0,
        failures: 0,
        inFlight: undefined,
        activeHandler: undefined,
        timer: undefined,
        explicitRefreshCount: 0,
        generation: 0,
    }
}

function serializeUsage(usage: AccountUsage | undefined): string {
    return usage === undefined ? "undefined" : JSON.stringify(usage)
}

/**
 * Delays after a failed usage read.
 *
 * A failed read is not an empty account, so the slot keeps its last snapshot and
 * retries on this schedule until a read succeeds. The last delay repeats, which
 * keeps a broken provider from turning into a request storm.
 */
const USAGE_RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 120_000, 300_000] as const

function nextUsageRetryDelayMs(failures: number): number {
    const index = Math.min(USAGE_RETRY_DELAYS_MS.length - 1, Math.max(0, failures - 1))
    return USAGE_RETRY_DELAYS_MS[index] ?? USAGE_RETRY_DELAYS_MS[0]
}

/** Remove credential-shaped fragments before a failure text reaches a surface. */
function describeUsageFailure(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error)
    const sanitized = raw
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "$1")
        .replace(/\b(sk|pk|ghp|glpat)-[A-Za-z0-9_-]{8,}/gi, "")
        .replace(/\b(token|key|secret|password)=[^\s&]+/gi, "$1=")
        .replace(/\s+/g, " ")
        .trim()
    return sanitized.length > 0 ? sanitized.slice(0, 200) : "Usage read failed"
}

/**
 * What a surface receives: the last successful reading plus the state of the
 * latest attempt.
 *
 * A provider that cannot answer says nothing about the account, so the previous
 * numbers keep standing and the failure is reported beside them instead of
 * replacing them.
 */
function withSlotStatus(slot: ProfileUsageSlot): AccountUsage | undefined {
    if (!slot.usage && slot.lastError === undefined) return undefined
    const base: AccountUsage = slot.usage ?? {
        profileId: slot.profileId,
        providerId: slot.providerId,
        currency: "",
        isAvailable: false,
    }
    return {
        ...base,
        ...(slot.lastError === undefined ? {} : { lastError: slot.lastError }),
        ...(slot.lastAttemptAt === 0 ? {} : { lastAttemptAt: new Date(slot.lastAttemptAt).toISOString() }),
    }
}

/**
 * Single workspace-scoped service owning provider account-usage polling, deduplication,
 * and fan-out across Sidebar RECENT and every active task window.
 */
export class WorkspaceAccountUsageService {
    private readonly subscribers = new Map<string, SubscriberState>()
    private readonly slots = new Map<string, ProfileUsageSlot>()
    private runtimeMutationDispose: (() => void) | undefined

    constructor(
        private readonly coordinator: AccountUsageCoordinator = accountUsageCoordinator,
        private readonly pollIntervalMs = 60_000,
        private readonly now: () => number = Date.now,
    ) {}

    private ensureRuntimeMutationSubscription(): void {
        if (this.runtimeMutationDispose) return
        try {
            this.runtimeMutationDispose = openAiCodexOAuthManager.subscribeToRuntimeMutations((event) => {
                this.invalidateProfile(event.profileId)
            })
        } catch {
            // Standalone unit tests may stub/omit OAuth runtime wiring.
        }
    }

    /** Return whether `id` currently holds an active subscription in the workspace service. */
    hasSubscriber(id: string): boolean {
        return this.subscribers.has(id)
    }

    /** Register a UI controller/surface subscriber and synchronize its current profile usage. */
    registerSubscriber(
        id: string,
        subscriber: WorkspaceAccountUsageSubscriber,
        options: { readonly visible?: boolean } = {},
    ): void {
        this.ensureRuntimeMutationSubscription()
        const existing = this.subscribers.get(id)
        if (existing) {
            this.syncSubscriber(id, { visible: options.visible ?? existing.visible })
            return
        }
        this.subscribers.set(id, {
            id,
            subscriber,
            visible: options.visible ?? false,
            profileKey: undefined,
            publishedProfileKey: undefined,
            publishedUsageSignature: undefined,
            hasPublished: false,
        })
        this.syncSubscriber(id, { visible: options.visible })
    }

    /** Update whether a registered surface is currently visible; stops timers once no visible subscriber remains. */
    setSubscriberVisible(id: string, visible: boolean): void {
        const sub = this.subscribers.get(id)
        if (!sub) return
        const becameVisible = !sub.visible && visible
        sub.visible = visible
        this.syncSubscriber(id, { visible, allowOptedOutRetry: becameVisible ? false : undefined })
    }

    /** Re-resolve a subscriber's active profile (e.g. after switching model/mode/task) and sync usage immediately. */
    restartSubscriber(id: string): void {
        const sub = this.subscribers.get(id)
        if (!sub) return
        const target = sub.subscriber.resolveTarget()
        if (target) {
            const slot = this.slots.get(target.profileKey)
            if (slot && slot.pollingAllowed === false && slot.supportsUsage !== false) {
                const switchedToDifferentProfile = sub.profileKey !== target.profileKey
                if (!slot.usage || (switchedToDifferentProfile && this.now() - slot.fetchedAt >= this.pollIntervalMs)) {
                    slot.singleReadCompleted = false
                }
            }
        }
        this.syncSubscriber(id, { allowOptedOutRetry: true })
    }

    /** Remove a disposed subscriber and release any unreferenced slot timers/in-flight requests. */
    unregisterSubscriber(id: string): void {
        const sub = this.subscribers.get(id)
        if (!sub) return
        const oldProfileKey = sub.profileKey
        this.subscribers.delete(id)
        if (oldProfileKey) {
            this.pruneSlotIfUnused(oldProfileKey)
        }
    }

    /**
     * Synchronously read cached usage for `profileKey`, never returning a previous
     * profile's snapshot.
     *
     * An expired reading is still returned with its own age: dropping it here is
     * what made the surface disappear between polls and after a failed read.
     */
    getCachedUsage(profileKey: string): AccountUsage | undefined {
        const slot = this.slots.get(profileKey)
        if (!slot?.hasReading) return undefined
        return withSlotStatus(slot)
    }

    /**
     * Re-evaluate `sub`'s bound target, clear stale usage on mismatch, and ensure at most one
     * workspace-wide fetch or timer runs for the resolved `profileKey`.
     */
    syncSubscriber(id: string, options: { readonly visible?: boolean; readonly allowOptedOutRetry?: boolean } = {}): void {
        const sub = this.subscribers.get(id)
        if (!sub) return
        if (options.visible !== undefined) {
            sub.visible = options.visible
        }

        const previousProfileKey = sub.profileKey
        const target = sub.subscriber.resolveTarget()
        const nextProfileKey = target?.profileKey
        sub.profileKey = nextProfileKey

        if (previousProfileKey && previousProfileKey !== nextProfileKey) {
            this.pruneSlotIfUnused(previousProfileKey)
        }

        if (!target || !nextProfileKey) {
            this.deliverToSubscriber(sub, undefined, undefined)
            return
        }

        let slot = this.slots.get(nextProfileKey)
        if (!slot) {
            slot = createProfileUsageSlot(target)
            this.slots.set(nextProfileKey, slot)
        } else {
            slot.target = target
        }

        const cached = this.getCachedUsage(nextProfileKey)
        this.deliverToSubscriber(sub, cached, nextProfileKey)

        if (!sub.visible) {
            this.pruneSlotIfUnused(nextProfileKey)
            return
        }

        if (this.shouldFetchSlot(slot, options.allowOptedOutRetry === true)) {
            void this.fetchSlot(slot).catch(() => undefined)
        } else if (!slot.inFlight && !slot.timer) {
            if (slot.failures > 0) {
                const remainingMs = Math.max(1, nextUsageRetryDelayMs(slot.failures) - (this.now() - slot.lastAttemptAt))
                this.scheduleSlotRetry(slot, remainingMs)
            } else if (slot.pollingAllowed === true) {
                this.scheduleSlotTimer(slot)
            }
        }
    }

    /**
     * Explicitly refresh one profile (manual refresh button or post reset-credit consumption),
     * bypassing cache TTL and broadcasting the updated snapshot to all subscribers on that profile.
     */
    async refreshProfile(target: WorkspaceAccountUsageTarget): Promise<AccountUsage | undefined> {
        let slot = this.slots.get(target.profileKey)
        if (!slot) {
            slot = createProfileUsageSlot(target)
            this.slots.set(target.profileKey, slot)
        } else {
            slot.target = target
        }

        slot.explicitRefreshCount += 1
        slot.generation += 1
        const generation = slot.generation
        this.stopSlotTimer(slot)
        slot.activeHandler?.abort?.()
        slot.activeHandler = undefined
        this.coordinator.deleteByPrefix(`${target.profile.id}:`)

        const handler = target.buildHandler()
        const loadAccountUsage = handler.getAccountUsage?.bind(handler)
        if (!loadAccountUsage) {
            handler.abort?.()
            slot.supportsUsage = false
            slot.pollingAllowed = false
            slot.hasReading = true
            slot.usage = undefined
            slot.fetchedAt = this.now()
            slot.explicitRefreshCount = Math.max(0, slot.explicitRefreshCount - 1)
            await this.fanOutSlotUsage(slot)
            return undefined
        }

        slot.supportsUsage = true
        const pollingAllowed = allowsAccountUsagePolling(handler)
        slot.pollingAllowed = pollingAllowed
        slot.activeHandler = handler
        slot.lastAttemptAt = this.now()

        let settledRun: Promise<void> | undefined
        const run = (async (): Promise<AccountUsage | undefined> => {
            try {
                const usage = await this.coordinator.get(slot.profileKey, async () =>
                    decorateProviderAccountUsage(target.profile, await loadAccountUsage()),
                )
                if (slot.generation !== generation || this.slots.get(slot.profileKey) !== slot) {
                    return usage
                }
                if (usage === undefined) {
                    if (slot.usage !== undefined) {
                        this.recordSlotFailure(slot, "Provider returned no usage reading")
                    } else {
                        this.recordSlotAbsent(slot, pollingAllowed)
                    }
                } else {
                    this.recordSlotSuccess(slot, usage, pollingAllowed)
                }
                await this.fanOutSlotUsage(slot)
                return withSlotStatus(slot)
            } catch (error) {
                if (slot.generation === generation && this.slots.get(slot.profileKey) === slot) {
                    this.recordSlotFailure(slot, describeUsageFailure(error))
                    await this.fanOutSlotUsage(slot)
                }
                Logger.warn(`[UsagePoll] Manual refresh failed: ${error}`)
                // Return the status-enriched snapshot so Controller/UI keep any
                // preserved reading and the failure status intact.
                return withSlotStatus(slot)
            } finally {
                if (slot.activeHandler === handler) {
                    handler.abort?.()
                    slot.activeHandler = undefined
                }
                if (slot.inFlight === settledRun) {
                    slot.inFlight = undefined
                }
                slot.explicitRefreshCount = Math.max(0, slot.explicitRefreshCount - 1)
                if (slot.generation === generation && this.slots.get(slot.profileKey) === slot) {
                    this.scheduleAfterSlotRead(slot, pollingAllowed)
                }
            }
        })()
        settledRun = run.then(
            () => undefined,
            () => undefined,
        )
        slot.inFlight = settledRun
        return await run
    }

    /** Invalidate cached usage for `profileId`, abort any in-flight reads, and refresh visible subscribers. */
    invalidateProfile(profileId: string): void {
        const normalizedId = profileId.trim()
        if (!normalizedId) return
        this.coordinator.deleteByPrefix(`${normalizedId}:`)
        const affectedKeys: string[] = []
        for (const [key, slot] of this.slots) {
            if (slot.profileId === normalizedId) {
                affectedKeys.push(key)
            }
        }
        this.invalidateSlotsAndResync(affectedKeys, (target) => target?.profile.id === normalizedId)
    }

    /** Invalidate cached usage across all profiles for `providerId` (e.g. CLI sign-in / sign-out). */
    invalidateProvider(providerId: string): void {
        const normalizedProvider = providerId.trim()
        if (!normalizedProvider) return
        const affectedKeys: string[] = []
        for (const [key, slot] of this.slots) {
            if (slot.providerId !== normalizedProvider) continue
            this.coordinator.deleteByPrefix(`${slot.profileId}:`)
            affectedKeys.push(key)
        }
        this.invalidateSlotsAndResync(affectedKeys, (target) => target?.profile.provider === normalizedProvider)
    }

    /** Clear all slots, timers, and subscribers (primarily for unit tests). */
    clear(): void {
        for (const slot of this.slots.values()) {
            slot.generation += 1
            this.stopSlotTimer(slot)
            slot.activeHandler?.abort?.()
            slot.activeHandler = undefined
            slot.inFlight = undefined
        }
        this.slots.clear()
        this.subscribers.clear()
        this.runtimeMutationDispose?.()
        this.runtimeMutationDispose = undefined
        this.coordinator.clear()
    }

    /** Exposed for unit tests inspecting shared workspace slot count. */
    slotCount(): number {
        return this.slots.size
    }

    private invalidateSlotsAndResync(
        slotKeys: readonly string[],
        matchesTarget: (target: WorkspaceAccountUsageTarget | undefined) => boolean,
    ): void {
        const keySet = new Set(slotKeys)
        for (const key of keySet) {
            const slot = this.slots.get(key)
            if (!slot) continue
            slot.generation += 1
            this.stopSlotTimer(slot)
            if (slot.explicitRefreshCount === 0) {
                slot.activeHandler?.abort?.()
                slot.activeHandler = undefined
                slot.inFlight = undefined
            }
            this.slots.delete(key)
        }

        for (const sub of this.subscribers.values()) {
            const target = sub.subscriber.resolveTarget()
            const previousWasInvalidated = sub.profileKey !== undefined && keySet.has(sub.profileKey)
            if (previousWasInvalidated || matchesTarget(target) || target?.profileKey !== sub.profileKey) {
                this.syncSubscriber(sub.id, { allowOptedOutRetry: true })
            }
        }
    }

    private hasAnySubscriber(profileKey: string): boolean {
        for (const sub of this.subscribers.values()) {
            if (sub.profileKey === profileKey) return true
        }
        return false
    }

    private hasVisibleSubscriber(profileKey: string): boolean {
        for (const sub of this.subscribers.values()) {
            if (sub.visible && sub.profileKey === profileKey) return true
        }
        return false
    }

    private pruneSlotIfUnused(profileKey: string): void {
        const slot = this.slots.get(profileKey)
        if (!slot) return
        if (!this.hasVisibleSubscriber(profileKey)) {
            this.stopSlotTimer(slot)
            if (slot.explicitRefreshCount === 0 && slot.inFlight) {
                slot.generation += 1
                slot.activeHandler?.abort?.()
                slot.activeHandler = undefined
                slot.inFlight = undefined
            }
        }
        if (!this.hasAnySubscriber(profileKey) && !slot.inFlight && !slot.hasReading) {
            this.slots.delete(profileKey)
        }
    }

    private shouldFetchSlot(slot: ProfileUsageSlot, allowOptedOutRetry: boolean): boolean {
        if (slot.inFlight || slot.supportsUsage === false) return false
        if (!slot.hasReading) return true
        // A failed read owns its own retry schedule, whatever the polling mode is.
        // Without this, a provider that does not poll would wait for a manual
        // refresh before showing usage again.
        if (slot.failures > 0) {
            return this.now() - slot.lastAttemptAt >= nextUsageRetryDelayMs(slot.failures)
        }
        if (slot.pollingAllowed === false) {
            return allowOptedOutRetry && !slot.singleReadCompleted
        }
        return this.now() - slot.fetchedAt >= this.pollIntervalMs
    }

    private scheduleSlotTimer(slot: ProfileUsageSlot): void {
        this.stopSlotTimer(slot)
        if (!this.hasVisibleSubscriber(slot.profileKey) || slot.pollingAllowed === false || slot.supportsUsage === false) {
            return
        }
        const generation = slot.generation
        const timer = setTimeout(() => {
            if (slot.timer === timer) {
                slot.timer = undefined
            }
            if (
                slot.generation !== generation ||
                this.slots.get(slot.profileKey) !== slot ||
                !this.hasVisibleSubscriber(slot.profileKey)
            ) {
                return
            }
            void this.fetchSlot(slot).catch(() => undefined)
        }, this.pollIntervalMs)
        timer.unref?.()
        slot.timer = timer
    }

    private stopSlotTimer(slot: ProfileUsageSlot): void {
        if (slot.timer) {
            clearTimeout(slot.timer)
            slot.timer = undefined
        }
    }

    /** Retry a failed read on the backoff schedule, independent of the poll interval. */
    private scheduleSlotRetry(slot: ProfileUsageSlot, delayMsOverride?: number): void {
        this.stopSlotTimer(slot)
        if (slot.supportsUsage === false) return
        const generation = slot.generation
        const delayMs = delayMsOverride ?? nextUsageRetryDelayMs(slot.failures)
        const timer = setTimeout(() => {
            if (slot.timer === timer) {
                slot.timer = undefined
            }
            if (slot.generation !== generation || this.slots.get(slot.profileKey) !== slot) return
            if (!this.hasVisibleSubscriber(slot.profileKey)) return
            void this.fetchSlot(slot).catch(() => undefined)
        }, delayMs)
        timer.unref?.()
        slot.timer = timer
    }

    private recordSlotSuccess(slot: ProfileUsageSlot, usage: AccountUsage, pollingAllowed: boolean): void {
        slot.usage = usage
        slot.hasReading = true
        slot.fetchedAt = this.now()
        slot.lastError = undefined
        slot.failures = 0
        if (!pollingAllowed) slot.singleReadCompleted = true
    }

    private recordSlotAbsent(slot: ProfileUsageSlot, pollingAllowed: boolean): void {
        slot.hasReading = true
        slot.fetchedAt = this.now()
        slot.lastError = undefined
        slot.failures = 0
        if (!pollingAllowed) slot.singleReadCompleted = true
    }

    private recordSlotFailure(slot: ProfileUsageSlot, message: string): void {
        slot.lastError = message
        slot.lastAttemptAt = this.now()
        slot.failures += 1
        slot.hasReading = true
    }

    /** One decision for both the poll cadence and the failure retry cadence. */
    private scheduleAfterSlotRead(slot: ProfileUsageSlot, pollingAllowed: boolean): void {
        if (!this.hasVisibleSubscriber(slot.profileKey)) return
        if (slot.failures > 0) {
            this.scheduleSlotRetry(slot)
            return
        }
        if (pollingAllowed) this.scheduleSlotTimer(slot)
    }

    private async fetchSlot(slot: ProfileUsageSlot): Promise<void> {
        if (slot.inFlight) return this.slots.get(slot.profileKey)?.inFlight
        const generation = slot.generation
        this.stopSlotTimer(slot)

        const handler = slot.target.buildHandler()
        const loadAccountUsage = handler.getAccountUsage?.bind(handler)
        if (!loadAccountUsage) {
            handler.abort?.()
            slot.supportsUsage = false
            slot.pollingAllowed = false
            slot.hasReading = true
            slot.usage = undefined
            slot.fetchedAt = this.now()
            await this.fanOutSlotUsage(slot)
            return
        }

        slot.supportsUsage = true
        const pollingAllowed = allowsAccountUsagePolling(handler)
        slot.pollingAllowed = pollingAllowed
        slot.activeHandler = handler
        slot.lastAttemptAt = this.now()

        let run: Promise<void> | undefined
        run = (async () => {
            try {
                if (slot.failures > 0) {
                    this.coordinator.deleteByPrefix(`${slot.profileId}:`)
                }
                const usage = await this.coordinator.get(slot.profileKey, async () =>
                    decorateProviderAccountUsage(slot.target.profile, await loadAccountUsage()),
                )
                if (slot.generation !== generation || this.slots.get(slot.profileKey) !== slot) {
                    return
                }
                if (usage === undefined) {
                    // Preserve an established reading when a subsequent read drops to undefined;
                    // treat an initial undefined as legitimately absent (e.g. signed-out or unsupported mode).
                    if (slot.usage !== undefined) {
                        this.recordSlotFailure(slot, "Provider returned no usage reading")
                    } else {
                        this.recordSlotAbsent(slot, pollingAllowed)
                    }
                } else {
                    this.recordSlotSuccess(slot, usage, pollingAllowed)
                }
                await this.fanOutSlotUsage(slot)
                this.scheduleAfterSlotRead(slot, pollingAllowed)
            } catch (error) {
                if (slot.generation !== generation || this.slots.get(slot.profileKey) !== slot) {
                    return
                }
                this.recordSlotFailure(slot, describeUsageFailure(error))
                await this.fanOutSlotUsage(slot)
                this.scheduleAfterSlotRead(slot, pollingAllowed)
                Logger.warn(`[UsagePoll] Failed: ${error}`)
            } finally {
                if (slot.activeHandler === handler) {
                    handler.abort?.()
                    slot.activeHandler = undefined
                }
                if (slot.inFlight === run) {
                    slot.inFlight = undefined
                }
            }
        })()

        slot.inFlight = run
        await run
    }

    private deliverToSubscriber(
        sub: SubscriberState,
        usage: AccountUsage | undefined,
        profileKey: string | undefined,
    ): Promise<void> | undefined {
        const signature = serializeUsage(usage)
        if (sub.hasPublished && sub.publishedProfileKey === profileKey && sub.publishedUsageSignature === signature) {
            return undefined
        }
        sub.hasPublished = true
        sub.publishedProfileKey = profileKey
        sub.publishedUsageSignature = signature
        try {
            return Promise.resolve(sub.subscriber.onUsage(usage, profileKey)).catch((error) => {
                Logger.warn(`[UsagePoll] Subscriber update failed (${sub.id}): ${error}`)
            })
        } catch (error) {
            Logger.warn(`[UsagePoll] Subscriber update failed (${sub.id}): ${error}`)
            return undefined
        }
    }

    private async fanOutSlotUsage(slot: ProfileUsageSlot): Promise<void> {
        const snapshot = withSlotStatus(slot)
        const deliveries: Promise<void>[] = []
        for (const sub of this.subscribers.values()) {
            if (sub.profileKey !== slot.profileKey) continue
            const pending = this.deliverToSubscriber(sub, snapshot, slot.profileKey)
            if (pending) deliveries.push(pending)
        }
        if (deliveries.length > 0) {
            await Promise.all(deliveries)
        }
    }
}

export const workspaceAccountUsageService = new WorkspaceAccountUsageService()

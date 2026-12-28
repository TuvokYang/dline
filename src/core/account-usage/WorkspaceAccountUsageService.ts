import type { AccountUsage } from "@core/api"
import { openAiCodexOAuthManager } from "@integrations/openai-codex/oauth"
import { xaiGrokOAuthManager } from "@integrations/xai-grok/oauth"
import { Logger } from "@shared/services/Logger"
import { readUsage, type UsageTarget, usageKey, usagePolicy, usageRevision } from "./provider-usage"
import { UsageSchedule } from "./UsageSchedule"

export interface WorkspaceAccountUsageSubscriber {
    readonly resolveTarget: () => UsageTarget | undefined
    readonly onUsage: (usage: AccountUsage | undefined) => void | Promise<void>
}

interface Subscriber {
    observer: WorkspaceAccountUsageSubscriber
    visible: boolean
    slot?: Slot
    target?: UsageTarget
    published?: string
}

type Trigger = "automatic" | "manual"
interface Flight {
    controller: AbortController
    result: Promise<AccountUsage | undefined>
    manual: boolean
}

interface Slot {
    key: string
    revision: string
    profileId: string
    providerId: string
    schedule: UsageSchedule
    lastSuccess?: AccountUsage
    failure?: { lastError: string; lastAttemptAt: string }
    unavailable?: boolean
    flight?: Flight
    timer?: NodeJS.Timeout
}

function snapshot(slot: Slot): AccountUsage | undefined {
    if (!slot.lastSuccess && !slot.failure && slot.schedule.policy.mode !== "manual" && !slot.unavailable) return undefined
    return {
        ...(slot.lastSuccess ?? { profileId: slot.profileId, providerId: slot.providerId, currency: "", isAvailable: false }),
        ...slot.failure,
    }
}

/** One active reader and one absolute deadline per workspace/Profile pair. */
export class WorkspaceAccountUsageService {
    private readonly subscribers = new Map<string, Subscriber>()
    private readonly slots = new Map<string, Slot>()
    private runtimeMutationDispose?: () => void

    constructor(
        private readonly now: () => number = Date.now,
        private readonly random: () => number = Math.random,
        private readonly observeCredentials?: (notify: (id: string) => void) => () => void,
    ) {}

    hasSubscriber(id: string): boolean {
        return this.subscribers.has(id)
    }

    registerSubscriber(id: string, observer: WorkspaceAccountUsageSubscriber, options: { visible?: boolean } = {}): void {
        const current = this.subscribers.get(id)
        if (!current) this.subscribers.set(id, { observer, visible: options.visible ?? false })
        this.syncSubscriber(id, options)
    }

    setSubscriberVisible(id: string, visible: boolean): void {
        this.syncSubscriber(id, { visible })
    }

    restartSubscriber(id: string): void {
        this.syncSubscriber(id)
    }

    unregisterSubscriber(id: string): void {
        const previous = this.subscribers.get(id)?.slot
        this.subscribers.delete(id)
        if (previous) this.reconcile(previous)
    }

    getCachedUsage(target: UsageTarget): AccountUsage | undefined {
        const slot = this.slots.get(usageKey(target))
        return slot && slot.revision === usageRevision(target) ? snapshot(slot) : undefined
    }

    syncSubscriber(id: string, options: { visible?: boolean } = {}): void {
        const sub = this.subscribers.get(id)
        if (!sub) return
        const previous = sub.slot
        const target = sub.observer.resolveTarget()
        sub.visible = options.visible ?? sub.visible
        sub.target = target
        sub.slot = target ? this.acquire(target) : undefined
        if (previous !== sub.slot) {
            sub.published = undefined
            if (previous) this.reconcile(previous)
        }
        this.deliver(sub)
        if (sub.slot) this.reconcile(sub.slot)
    }

    /** A reset is already committed. Discard only reads that started before it. */
    refreshProfile(target: UsageTarget, afterReset = false): Promise<AccountUsage | undefined> {
        const slot = this.acquire(target)
        if (!slot || !slot.schedule.policy.allowManualRefresh) return Promise.resolve(undefined)
        if (afterReset) this.cancel(slot)
        return this.fetchSlot(slot, target, "manual")
    }

    invalidateProfile(id: string): void {
        this.invalidate((slot) => slot.profileId === id.trim())
    }

    invalidateProvider(id: string): void {
        this.invalidate((slot) => slot.providerId === id.trim())
    }

    clear(): void {
        for (const slot of this.slots.values()) this.cancel(slot)
        this.slots.clear()
        this.subscribers.clear()
        this.runtimeMutationDispose?.()
        this.runtimeMutationDispose = undefined
    }

    slotCount(): number {
        return this.slots.size
    }

    private invalidate(matches: (slot: Slot) => boolean): void {
        const affected = new Set([...this.slots.values()].filter(matches))
        for (const slot of affected) {
            this.slots.delete(slot.key)
            this.cancel(slot)
        }
        for (const [id, sub] of this.subscribers) {
            if (sub.slot && affected.has(sub.slot)) this.syncSubscriber(id)
        }
    }

    private acquire(target: UsageTarget): Slot | undefined {
        const key = usageKey(target)
        const revision = usageRevision(target)
        const previous = this.slots.get(key)
        if (previous?.revision === revision) return previous
        if (previous) {
            this.slots.delete(key)
            this.cancel(previous)
        }
        const schedule = new UsageSchedule(usagePolicy(target), this.now, this.random)
        if (schedule.policy.mode === "disabled") return undefined
        const slot: Slot = { key, revision, schedule, profileId: target.profile.id, providerId: target.profile.provider }
        this.slots.set(key, slot)
        this.runtimeMutationDispose ??= this.observeCredentials?.((id) => {
            for (const [key, sub] of this.subscribers) {
                if (sub.slot?.profileId === id) this.syncSubscriber(key)
            }
        })
        // Never transfer a cached value or a stale handler across credential generations.
        if (previous) {
            for (const sub of this.subscribers.values()) {
                if (sub.slot !== previous) continue
                sub.slot = slot
                sub.target = target
                sub.published = undefined
                this.deliver(sub)
            }
        }
        return slot
    }

    private stopTimer(slot: Slot): void {
        if (slot.timer) clearTimeout(slot.timer)
        slot.timer = undefined
    }

    private cancel(slot: Slot): void {
        this.stopTimer(slot)
        const flight = slot.flight
        slot.flight = undefined
        flight?.controller.abort()
    }

    private reconcile(slot: Slot): void {
        if (this.slots.get(slot.key) !== slot) return
        const { policy } = slot.schedule
        const active = [...this.subscribers.values()].find((sub) => sub.slot === slot && (sub.visible || !policy.pauseWhenHidden))
        if (!active?.target) {
            if (!slot.flight?.manual) this.cancel(slot)
            return
        }
        if (slot.flight || slot.timer || slot.unavailable || policy.mode !== "automatic") return
        if (!slot.lastSuccess && !slot.failure) slot.schedule.activate()
        const remaining = slot.schedule.remainingMs
        if (remaining === undefined) return
        if (remaining === 0) {
            void this.fetchSlot(slot, active.target, "automatic")
            return
        }
        slot.timer = setTimeout(() => {
            slot.timer = undefined
            this.reconcile(slot)
        }, remaining)
        slot.timer.unref?.()
    }

    private fetchSlot(slot: Slot, target: UsageTarget, trigger: Trigger): Promise<AccountUsage | undefined> {
        if (slot.flight) {
            if (trigger === "manual") slot.flight.manual = true
            return slot.flight.result
        }
        this.stopTimer(slot)
        const controller = new AbortController()
        // Publish the in-flight identity before running provider code, including synchronous setup.
        const result = Promise.resolve().then(async () => {
            const started = this.now()
            const reading = await readUsage(target, controller.signal)
            if (controller.signal.aborted || this.slots.get(slot.key) !== slot) return undefined
            slot.flight = undefined
            slot.unavailable = false
            switch (reading.kind) {
                case "success":
                    slot.lastSuccess = reading.usage
                    slot.failure = undefined
                    slot.schedule.success(trigger)
                    break
                case "failed":
                    slot.failure = { lastError: reading.message, lastAttemptAt: new Date(started).toISOString() }
                    slot.schedule.failure()
                    break
                case "unavailable":
                case "unsupported":
                    // A rejected credential is not a transient failure. Do not present a prior balance as current.
                    if (reading.message) {
                        slot.lastSuccess = undefined
                        slot.failure = { lastError: reading.message, lastAttemptAt: new Date(started).toISOString() }
                    }
                    slot.unavailable = true
                    slot.schedule.suspend()
                    break
            }
            this.reconcile(slot)
            for (const sub of this.subscribers.values()) if (sub.slot === slot) this.deliver(sub)
            return snapshot(slot)
        })
        slot.flight = { controller, result, manual: trigger === "manual" }
        return result
    }

    private deliver(sub: Subscriber): void {
        const value = sub.slot ? snapshot(sub.slot) : undefined
        const signature = JSON.stringify(value) ?? "absent"
        if (sub.published === signature) return
        sub.published = signature
        const failed = () => {
            if (sub.published === signature) sub.published = undefined
            Logger.warn("[UsagePoll] Subscriber delivery failed")
        }
        try {
            void Promise.resolve(sub.observer.onUsage(value)).catch(failed)
        } catch {
            failed()
        }
    }
}

export const workspaceAccountUsageService = new WorkspaceAccountUsageService(Date.now, Math.random, (notify) => {
    const disposeCodex = openAiCodexOAuthManager.subscribeToRuntimeMutations((event) => notify(event.profileId))
    const disposeXaiGrok = xaiGrokOAuthManager.subscribeToRuntimeMutations((event) => notify(event.profileId))
    return () => {
        disposeCodex()
        disposeXaiGrok()
    }
})

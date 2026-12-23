export interface UsageRefreshPolicy {
    mode: "automatic" | "manual" | "disabled"
    allowManualRefresh: boolean
    refreshOnActivate: boolean
    pauseWhenHidden: boolean
    intervalMs: number
    retryDelaysMs: readonly [number, ...number[]]
    failureThreshold: number
    slowIntervalMs: number
    recoverySuccesses: number
    jitterRatio: number
}

const defaults: UsageRefreshPolicy = {
    mode: "automatic",
    allowManualRefresh: true,
    refreshOnActivate: true,
    pauseWhenHidden: true,
    intervalMs: 60_000,
    retryDelaysMs: [15_000, 60_000, 120_000],
    failureThreshold: 10,
    slowIntervalMs: 300_000,
    recoverySuccesses: 3,
    jitterRatio: 0.2,
}

/** A Profile keeps the same deadline across visibility changes and additional subscribers. */
export class UsageSchedule {
    private retryIndex = 0
    private totalFailures = 0
    private slowSuccesses = 0
    private deadline?: number

    readonly policy: Readonly<UsageRefreshPolicy>

    constructor(
        overrides: Partial<UsageRefreshPolicy>,
        private readonly now: () => number,
        private readonly random: () => number,
    ) {
        this.policy = { ...defaults, ...overrides }
    }

    activate(): void {
        if (this.policy.mode !== "automatic" || this.deadline !== undefined) return
        if (this.policy.refreshOnActivate) this.deadline = this.now()
        else this.schedule(this.policy.intervalMs)
    }

    suspend(): void {
        this.deadline = undefined
    }

    get remainingMs(): number | undefined {
        return this.deadline === undefined ? undefined : Math.max(0, this.deadline - this.now())
    }

    failure(): void {
        if (this.policy.mode !== "automatic") return
        const { failureThreshold, retryDelaysMs, slowIntervalMs } = this.policy
        this.slowSuccesses = 0
        this.totalFailures = Math.min(failureThreshold, this.totalFailures + 1)
        if (this.totalFailures === failureThreshold) {
            this.schedule(slowIntervalMs)
            return
        }
        this.schedule(retryDelaysMs[this.retryIndex])
        this.retryIndex = (this.retryIndex + 1) % retryDelaysMs.length
    }

    success(trigger: "automatic" | "manual"): void {
        if (this.policy.mode !== "automatic") return
        this.retryIndex = 0
        if (this.totalFailures === this.policy.failureThreshold) {
            if (trigger === "automatic") this.slowSuccesses++
            if (this.slowSuccesses < this.policy.recoverySuccesses) {
                this.schedule(this.policy.slowIntervalMs)
                return
            }
            this.totalFailures = 0
            this.slowSuccesses = 0
        }
        this.schedule(this.policy.intervalMs)
    }

    private schedule(baseMs: number): void {
        this.deadline = this.now() + baseMs + Math.round(baseMs * this.policy.jitterRatio * this.random())
    }
}

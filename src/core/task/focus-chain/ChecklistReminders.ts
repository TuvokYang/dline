import type { FocusChainSettings } from "@shared/FocusChainSettings"
import type { ChecklistRun } from "@shared/focus-chain-utils"

const MINUTE_MS = 60_000
const MAX_REVIEW_JITTER = 0.2

function reviewCycle(startMs: number) {
    // Keep the sample stable across previews and retries while honoring a changed minimum.
    return { startMs, factor: 1 + Math.random() * MAX_REVIEW_JITTER }
}

/** A projection is speculative until the corresponding provider request is acknowledged. */
export class ChecklistReminders {
    private rounds = 0
    private remindedRound = 0
    private remindedMs = 0
    private readonly reviews = new Map<string | number, ReturnType<typeof reviewCycle>>()

    newList(rounds = 0): void {
        this.reviews.clear()
        this.reset(rounds)
    }

    reset(rounds = 0): void {
        this.rounds = rounds
        this.remindedRound = 0
        this.remindedMs = 0
    }

    beginRequest(): void {
        this.rounds++
    }

    due(settings: Required<FocusChainSettings>, run: ChecklistRun | undefined, next: boolean): boolean {
        const round = this.rounds + Number(next)
        // Round four is the first request after three complete rounds with no new check mark.
        if (round > settings.progressRounds && round - this.remindedRound >= settings.progressRounds) return true
        if (!run || run.current === null) return false
        const elapsed = this.runtime(run) - run.lastCompletionMs
        return elapsed - this.remindedMs >= settings.progressMinutes * MINUTE_MS
    }

    /** Recheck only after another full interval of work on this item, even if the current item changed twice. */
    reviewDue(run: ChecklistRun | undefined, minutes: number): boolean {
        if (!run || run.current === null) return false
        const id = run.itemIds?.[run.current] ?? run.current
        let cycle = this.reviews.get(id)
        if (!cycle) {
            cycle = reviewCycle(0)
            this.reviews.set(id, cycle)
        }
        const elapsed = run.itemMs[run.current] + (this.runtime(run) - run.elapsedMs)
        return elapsed - cycle.startMs >= Math.round(minutes * MINUTE_MS * cycle.factor)
    }

    acknowledge(run: ChecklistRun | undefined, review: boolean): void {
        if (review && run && run.current !== null) {
            const elapsed = run.itemMs[run.current] + (this.runtime(run) - run.elapsedMs)
            this.reviews.set(run.itemIds?.[run.current] ?? run.current, reviewCycle(elapsed))
        }
        this.remindedRound = this.rounds
        if (run) this.remindedMs = this.runtime(run) - run.lastCompletionMs
    }

    private runtime(run: ChecklistRun): number {
        return run.elapsedMs + (run.activeSince === undefined ? 0 : Math.max(0, Date.now() - run.activeSince))
    }
}

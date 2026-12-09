import { e2e } from "./helpers"

/**
 * One named part of a functional scenario that shares a single VS Code launch.
 *
 * A step owns its own setup: it must leave settings, tasks and mock queues in a
 * state the next step can start from, because the launch is not repeated.
 */
export interface FunctionalStep {
    /** The observable behavior this step proves; shown as the Playwright step title. */
    readonly name: string
    readonly run: () => Promise<void>
}

export interface FunctionalJourneyOptions {
    /**
     * Wall-clock budget for every step of the journey.
     *
     * A single launch amortizes Electron start-up over the whole file, so the
     * per-test timeout must cover the scenarios instead of one task.
     */
    readonly timeoutMs?: number
}

/**
 * Run related functional scenarios in one launched VS Code window.
 *
 * The functional tier used to launch VS Code once per test, which made Electron
 * start-up and extension activation the dominant cost: 151 scenarios meant 151
 * launches. Grouping the scenarios of one file into a journey keeps every
 * assertion while paying that cost once.
 *
 * Steps run in order and stop at the first failure, so a broken step keeps the
 * remaining scenarios from hiding the original defect. Only group scenarios that
 * do not need a fresh installation: a step that asserts first-launch behavior
 * (history import, welcome, onboarding) stays its own `e2e(...)` test.
 */
export async function functionalJourney(steps: readonly FunctionalStep[], options: FunctionalJourneyOptions = {}): Promise<void> {
    if (options.timeoutMs !== undefined) e2e.setTimeout(options.timeoutMs)
    for (const step of steps) {
        await e2e.step(step.name, step.run)
    }
}

import { availableParallelism } from "node:os"

/**
 * Worker budget shared by every Vitest project.
 *
 * Per-file module-graph evaluation dominates this suite, so wall time falls almost
 * linearly with workers until the machine saturates. Hyperthread siblings add little for
 * that CPU-bound work, so target one worker per physical core (half the logical count),
 * with a floor that keeps small CI runners useful and a ceiling that bounds per-worker
 * memory. Vitest rejects projects that share a `sequence.groupOrder` while declaring
 * different `maxWorkers`, so every project must use this one value.
 */
export const testWorkerCount = Math.max(4, Math.min(8, Math.floor(availableParallelism() / 2)))

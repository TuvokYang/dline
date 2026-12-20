import { strict as assert } from "node:assert"
import type { StateManager } from "@core/storage/StateManager"
import type { ResolvedApiConfiguration } from "@shared/api-configuration-scope"

/** Reject reads for another task, including accidental use of a telemetry ULID. */
export function taskApiResolver(
    expectedTaskId: string,
    resolution: ResolvedApiConfiguration = { configuration: {}, sources: {}, usedFallback: true },
): StateManager["resolveApiConfiguration"] {
    return (taskId) => {
        assert.equal(taskId, expectedTaskId)
        return resolution
    }
}

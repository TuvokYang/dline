import type { SpawnOverrides, SpawnSelection } from "@shared/spawn-task"
import type { Mode } from "@shared/storage/types"

/** Private approval payload. Never attach this to an invocation or a conversation message. */
export interface SpawnApproval {
    readonly kind: "spawn_approval"
    readonly blockId: string
    readonly mode: Mode
    readonly profileId: string
    readonly selection: SpawnSelection
    readonly overrides: SpawnOverrides
}

/** Host-owned peer-task launch used by the admitted `spawn_task` handler. */
export interface PeerTaskSpawnPort {
    spawn(input: {
        readonly task: string
        readonly mode: Mode
        readonly profile: string
        readonly profileId?: string
        readonly overrides?: SpawnOverrides
        readonly context?: string
        readonly signal: AbortSignal
    }): Promise<{ readonly childTaskId: string }>
}

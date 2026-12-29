import {
    ContextTransitionEngine,
    type ContextTransitionEngineDeps,
} from "@core/controller/context-transition/ContextTransitionEngine"
import { ProfileTransitionPolicy } from "@core/controller/context-transition/policies/ProfileTransitionPolicy"
import type { ProfileSwitchRequestResult, ProfileSwitchSnapshot } from "@shared/profile-switch"
import type { ProfileSwitchDependencies, ProfileSwitchRequest } from "./types"

/** Profile transitions own a separate lease and have no composer draft carrier. */
export class ProfileSwitchCoordinator {
    private readonly engine: ContextTransitionEngine
    private readonly policy: ProfileTransitionPolicy

    constructor(deps: ProfileSwitchDependencies) {
        this.engine = new ContextTransitionEngine({
            lease: deps.lease,
            compaction: inertCompaction(),
            postState: deps.postState,
            createId: deps.createId,
        })
        this.policy = new ProfileTransitionPolicy({
            bindings: deps.bindings,
            occupied: deps.occupied,
            commit: deps.commit,
            getTaskId: deps.getTaskId,
        })
    }

    /** Request a direct or confirmation-gated Profile transition. */
    async request(input: ProfileSwitchRequest): Promise<ProfileSwitchRequestResult> {
        return this.engine.request(this.policy, input)
    }

    /** Adopt the target bindings after the user acknowledges the window notice. */
    async confirm(operationId: string): Promise<ProfileSwitchRequestResult> {
        return this.engine.confirm(operationId)
    }

    /** Cancel only the active awaiting-confirmation operation. */
    async cancel(operationId: string): Promise<ProfileSwitchRequestResult> {
        return this.engine.cancel(operationId)
    }

    /** Return a detached read-only transaction snapshot. */
    getSnapshot(): ProfileSwitchSnapshot {
        const snapshot = this.engine.getSnapshot<ProfileSwitchSnapshot>("profile")
        return {
            ...snapshot,
            targetModes: snapshot.targetModes ? [...snapshot.targetModes] : undefined,
        }
    }

    /** Release resources during task lifecycle cleanup. */
    async reset(reason = "Profile switch reset."): Promise<void> {
        await this.engine.reset(reason)
    }
}

/**
 * Supply the engine with a compaction port a Profile switch can never reach.
 *
 * A standalone Profile coordinator owns no Mode transition, and its policy never
 * requests compaction, so this port exists only to satisfy the shared engine
 * contract without granting the switch any compaction authority.
 */
function inertCompaction(): ContextTransitionEngineDeps["compaction"] {
    return {
        compact: async () => "completed" as const,
        abort: async () => undefined,
        complete: async () => undefined,
    }
}

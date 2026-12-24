import { useApiProfiles } from "@components/settings/providers/useApiProfiles"
import type { ApiProfile } from "@shared/proto/dline/profile"
import type { Settings } from "@shared/proto/dline/state"
import { useCallback } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { draftTaskSettings, useTaskDraftRuntime } from "@/context/TaskDraftRuntimeContext"
import { resolveProfileDisplayState } from "../task-header/profileDisplayState"

function boundProfileId(
    profiles: readonly ApiProfile[],
    loaded: boolean,
    profileId: string | undefined,
    profileName: string | undefined,
): string | undefined {
    const resolved = resolveProfileDisplayState({ profiles, loaded, profileId, profileName })
    return resolved.kind === "selected" ? resolved.profile.id : undefined
}

/**
 * Builds the new-task settings from the Recent screen's temporary choices.
 * Both modes inherit only when their draft still matches the bound Profile.
 */
export function useDraftTaskSettings(): () => Settings | undefined {
    const draftRuntime = useTaskDraftRuntime()
    const { apiConfiguration } = useExtensionState()
    const { profiles, loaded } = useApiProfiles()
    return useCallback(() => {
        if (!draftRuntime) return undefined
        return draftTaskSettings(draftRuntime.drafts, {
            plan: boundProfileId(profiles, loaded, apiConfiguration?.planModeProfileId, apiConfiguration?.planModeProfile),
            act: boundProfileId(profiles, loaded, apiConfiguration?.actModeProfileId, apiConfiguration?.actModeProfile),
        })
    }, [apiConfiguration, draftRuntime, loaded, profiles])
}

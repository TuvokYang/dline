import type { ApiProfile } from "@shared/proto/dline/profile"
import type { SpawnOverrides } from "@shared/spawn-task"
import type { Mode } from "@shared/storage/types"
import { createContext, type ReactNode, useContext, useState } from "react"
import { resolveProfileDisplayState } from "@/components/chat/task-header/profileDisplayState"
import { useApiProfiles } from "@/components/settings/providers/useApiProfiles"
import { useExtensionState } from "@/context/ExtensionStateContext"

interface SpawnDraft extends SpawnOverrides {
    readonly profileId: string
}

interface Approval {
    readonly options: ApiProfile[]
    readonly profile?: ApiProfile
    readonly loading: boolean
    readonly unavailable: boolean
    readonly choice?: SpawnDraft
    readonly invalidBudget: boolean
    select(id: string): void
    edit(patch: Partial<SpawnOverrides>): void
    setInvalidBudget(invalid: boolean): void
}

const Context = createContext<Approval | undefined>(undefined)

export function useSpawnApproval() {
    return useContext(Context)
}

/** One mounted approval owns both the card controls and the decision button. */
export function SpawnApproval({ mode, children }: { mode: Mode; children: ReactNode }) {
    const { apiConfiguration } = useExtensionState()
    const { profiles, loaded, error } = useApiProfiles()
    const [draft, setDraft] = useState<SpawnDraft>()
    const [invalidBudget, setInvalidBudget] = useState(false)
    const plan = mode === "plan"
    const binding = resolveProfileDisplayState({
        profiles,
        loaded,
        error,
        profileId: draft?.profileId ?? (plan ? apiConfiguration?.planModeProfileId : apiConfiguration?.actModeProfileId),
        profileName: plan ? apiConfiguration?.planModeProfile : apiConfiguration?.actModeProfile,
    })
    const options = profiles.filter((profile) => profile.enabled && profile.usedFor.includes(mode))
    const profile = binding.kind === "selected" && options.includes(binding.profile) ? binding.profile : undefined
    const choice = profile ? (draft ?? { profileId: profile.id }) : undefined
    const select = (profileId: string) => {
        setInvalidBudget(false)
        setDraft({ profileId })
    }
    const edit = (patch: Partial<SpawnOverrides>) => {
        if (!profile) return
        setDraft((current) => ({ ...current, profileId: profile.id, ...patch }))
    }
    return (
        <Context.Provider
            value={{
                options,
                profile,
                loading: !loaded && !error,
                unavailable: Boolean(error),
                choice,
                invalidBudget,
                select,
                edit,
                setInvalidBudget,
            }}>
            {children}
        </Context.Provider>
    )
}

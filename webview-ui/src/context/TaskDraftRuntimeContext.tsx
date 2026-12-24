import type { Settings } from "@shared/proto/dline/state"
import { Settings as SettingsProto } from "@shared/proto/dline/state"
import type { Mode } from "@shared/storage/types"
import { type TaskServiceTierOverride, taskServiceTierOverrideToFields } from "@shared/task-provider-overrides"
import { type TaskReasoningOverride, taskReasoningOverrideToFields } from "@shared/task-reasoning"
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react"

/** Temporary model, reasoning and service-tier choices made before a task exists. */
export interface DraftModeOverrides {
    /** The Profile the choices were made against; a different binding falls back to its own Profile. */
    readonly profileId: string
    readonly modelOverride?: string
    readonly reasoningOverride?: TaskReasoningOverride
    readonly serviceTierOverride?: TaskServiceTierOverride
}

export type DraftRuntimeState = Partial<Record<Mode, DraftModeOverrides>>

export interface TaskDraftRuntime {
    readonly drafts: DraftRuntimeState
    selectModel(mode: Mode, profileId: string, model: string | undefined): void
    selectReasoning(mode: Mode, profileId: string, override: TaskReasoningOverride | undefined): void
    selectServiceTier(mode: Mode, profileId: string, override: TaskServiceTierOverride | undefined): void
    clear(): void
}

const TaskDraftRuntimeContext = createContext<TaskDraftRuntime | undefined>(undefined)

function cleanOverrides(
    profileId: string,
    overrides: Partial<Omit<DraftModeOverrides, "profileId">>,
): DraftModeOverrides | undefined {
    const cleaned: DraftModeOverrides = {
        profileId,
        ...(overrides.modelOverride ? { modelOverride: overrides.modelOverride } : {}),
        ...(overrides.reasoningOverride && overrides.reasoningOverride.kind !== "inherit"
            ? { reasoningOverride: overrides.reasoningOverride }
            : {}),
        ...(overrides.serviceTierOverride && overrides.serviceTierOverride.kind !== "inherit"
            ? { serviceTierOverride: overrides.serviceTierOverride }
            : {}),
    }
    return cleaned.modelOverride || cleaned.reasoningOverride || cleaned.serviceTierOverride ? cleaned : undefined
}

function sameOverrides(left: DraftModeOverrides | undefined, right: DraftModeOverrides): boolean {
    return (
        left?.profileId === right.profileId &&
        left.modelOverride === right.modelOverride &&
        left.reasoningOverride === right.reasoningOverride &&
        left.serviceTierOverride === right.serviceTierOverride
    )
}

/**
 * Holds the Recent screen's temporary runtime selections in Webview memory only.
 * Nothing here enters global settings, the Profile catalog or task storage until a
 * new task explicitly inherits the values through its creation request.
 */
export function TaskDraftRuntimeProvider({ children }: { children: ReactNode }) {
    const [drafts, setDrafts] = useState<DraftRuntimeState>({})

    const update = useCallback((mode: Mode, profileId: string, patch: Partial<Omit<DraftModeOverrides, "profileId">>) => {
        setDrafts((current) => {
            const stored = current[mode]
            const base = stored?.profileId === profileId ? stored : undefined
            const next = cleanOverrides(profileId, { ...base, ...patch })
            if (!next) {
                if (!stored) return current
                const { [mode]: _removed, ...rest } = current
                return rest
            }
            if (sameOverrides(stored, next)) return current
            return { ...current, [mode]: next }
        })
    }, [])

    const selectModel = useCallback(
        (mode: Mode, profileId: string, model: string | undefined) =>
            update(mode, profileId, { modelOverride: model || undefined }),
        [update],
    )
    const selectReasoning = useCallback(
        (mode: Mode, profileId: string, override: TaskReasoningOverride | undefined) =>
            update(mode, profileId, { reasoningOverride: override }),
        [update],
    )
    const selectServiceTier = useCallback(
        (mode: Mode, profileId: string, override: TaskServiceTierOverride | undefined) =>
            update(mode, profileId, { serviceTierOverride: override }),
        [update],
    )
    const clear = useCallback(() => setDrafts((current) => (Object.keys(current).length ? {} : current)), [])

    const value = useMemo<TaskDraftRuntime>(
        () => ({ drafts, selectModel, selectReasoning, selectServiceTier, clear }),
        [clear, drafts, selectModel, selectReasoning, selectServiceTier],
    )
    return <TaskDraftRuntimeContext.Provider value={value}>{children}</TaskDraftRuntimeContext.Provider>
}

export function useTaskDraftRuntime(): TaskDraftRuntime | undefined {
    return useContext(TaskDraftRuntimeContext)
}

/** Returns the mode's draft only while it still belongs to the currently bound Profile. */
export function draftForProfile(
    drafts: DraftRuntimeState | undefined,
    mode: Mode,
    profileId: string | undefined,
): DraftModeOverrides | undefined {
    const draft = drafts?.[mode]
    return draft && profileId && draft.profileId === profileId ? draft : undefined
}

function writeModeSettings(settings: Partial<Settings>, mode: Mode, draft: DraftModeOverrides): void {
    const reasoning = draft.reasoningOverride ? taskReasoningOverrideToFields(draft.reasoningOverride) : undefined
    const tier = draft.serviceTierOverride ? taskServiceTierOverrideToFields(draft.serviceTierOverride) : undefined
    if (mode === "plan") {
        if (draft.modelOverride) settings.planModeModelOverride = draft.modelOverride
        if (reasoning?.kind) settings.planModeReasoningOverrideKind = reasoning.kind
        if (reasoning?.effort !== undefined) settings.planModeReasoningOverrideEffort = reasoning.effort
        if (reasoning?.budgetTokens !== undefined) settings.planModeThinkingBudgetTokens = reasoning.budgetTokens
        if (tier?.kind) settings.planModeServiceTierOverrideKind = tier.kind
        if (tier?.tier !== undefined) settings.planModeServiceTierOverrideTier = tier.tier
        return
    }
    if (draft.modelOverride) settings.actModeModelOverride = draft.modelOverride
    if (reasoning?.kind) settings.actModeReasoningOverrideKind = reasoning.kind
    if (reasoning?.effort !== undefined) settings.actModeReasoningOverrideEffort = reasoning.effort
    if (reasoning?.budgetTokens !== undefined) settings.actModeThinkingBudgetTokens = reasoning.budgetTokens
    if (tier?.kind) settings.actModeServiceTierOverrideKind = tier.kind
    if (tier?.tier !== undefined) settings.actModeServiceTierOverrideTier = tier.tier
}

/** Converts the draft choices effective for the current Profile bindings into new-task settings. */
export function draftTaskSettings(
    drafts: DraftRuntimeState | undefined,
    profileIds: Partial<Record<Mode, string>>,
): Settings | undefined {
    if (!drafts) return undefined
    const settings: Partial<Settings> = {}
    for (const mode of ["plan", "act"] as const) {
        const draft = draftForProfile(drafts, mode, profileIds[mode])
        if (draft) writeModeSettings(settings, mode, draft)
    }
    return Object.keys(settings).length > 0 ? SettingsProto.create(settings) : undefined
}

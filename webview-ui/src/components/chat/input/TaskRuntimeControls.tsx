import { useApiProfiles } from "@components/settings/providers/useApiProfiles"
import { useProviderModelOptions } from "@components/settings/providers/useProviderModelOptions"
import { updateTaskSettings } from "@components/settings/utils/settingsHandlers"
import { Select, SelectItem, SelectTrigger, SelectValue } from "@components/ui/select"
import { Tooltip, TooltipContent, TooltipTrigger } from "@components/ui/tooltip"
import { useExtensionState } from "@context/ExtensionStateContext"
import { draftForProfile, useTaskDraftRuntime } from "@context/TaskDraftRuntimeContext"
import type { Settings } from "@shared/proto/dline/state"
import { resolveProfileCatalogKey, resolveProfileModelId, resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import { taskModelId, withTaskModel } from "@shared/providers/task-model"
import { resolveThinkingBudgetBounds } from "@shared/providers/thinking-budget"
import type { OpenAiServiceTier } from "@shared/storage/types"
import { profileServiceTierEnabled, resolveProfileServiceTier } from "@shared/task-provider-overrides"
import { resolveProfileReasoningConfig, resolveTaskThinkingConfig, validateTaskReasoningOverride } from "@shared/task-reasoning"
import { BrainIcon } from "lucide-react"
import { useEffect, useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { resolveProfileDisplayState } from "../task-header/profileDisplayState"
import { ComposerMenuTitle, ComposerSelectMenu } from "./ComposerMenu"
import { type RuntimeControlError, runtimeControlErrorText, thinkingEffortLabel } from "./runtime-presentation"
import { TaskModelControl } from "./TaskModelControl"
import { TaskServiceTierControl } from "./TaskServiceTierControl"

/** Task-local model, reasoning and service-tier controls for the chat input toolbar. */
export function TaskRuntimeControls() {
    const { t } = useUiTranslation()
    const { apiConfiguration, taskLockStatus, mode, taskViewState } = useExtensionState()
    const { profiles, loaded, error: loadError } = useApiProfiles()
    const draftRuntime = useTaskDraftRuntime()
    const [errorState, setError] = useState<RuntimeControlError>()
    const error = errorState ? runtimeControlErrorText(errorState, t) : undefined

    const taskId = taskViewState?.taskId
    const profileId = mode === "plan" ? apiConfiguration?.planModeProfileId : apiConfiguration?.actModeProfileId
    const profileName = mode === "plan" ? apiConfiguration?.planModeProfile : apiConfiguration?.actModeProfile
    const binding = resolveProfileDisplayState({ profiles, loaded, error: loadError, profileId, profileName })
    const base = binding.kind === "selected" ? binding.profile : undefined
    const draft = taskId ? undefined : draftForProfile(draftRuntime?.drafts, mode, base?.id)
    const override = taskId ? taskModelId(apiConfiguration, mode) : draft?.modelOverride
    const catalogKey = base ? resolveProfileCatalogKey(base) : ""
    const {
        models: providerModels,
        defaultModelId: providerDefaultModelId,
        options,
        modelRefresh,
        listingError,
    } = useProviderModelOptions({
        providerId: catalogKey,
        profileId: base?.id,
        baseUrl: base?.baseUrl,
        listingEnabled: Boolean(base?.id && !taskLockStatus?.isLocked),
        checkOnOpen: false,
    })
    const profile = base && withTaskModel(base, override, { models: providerModels, defaultModelId: providerDefaultModelId })
    const effectiveModelInfo = profile
        ? resolveProfileModelInfo(profile, { models: providerModels, defaultModelId: providerDefaultModelId })
        : undefined
    const profileReasoning = resolveProfileReasoningConfig(profile, effectiveModelInfo?.capabilities)
    const thinking = resolveTaskThinkingConfig(effectiveModelInfo?.capabilities)
    const effortLevels = (thinking?.effortLevels ?? []).filter((effort) => thinking?.canDisable !== false || effort !== "none")
    const budgetBounds = thinking ? resolveThinkingBudgetBounds(thinking) : undefined
    const maxBudget = budgetBounds?.maximum
    const minBudget = thinking?.canDisable === false ? budgetBounds?.minimum : 0
    const supportsEffort = thinking?.mode === "effort" && effortLevels.length > 0
    const supportsBudget = thinking?.mode === "budget" && budgetBounds !== undefined
    const supportsServiceTier = profileServiceTierEnabled(profile)

    const reasoningOverride = taskId
        ? mode === "plan"
            ? apiConfiguration?.planModeReasoningOverride
            : apiConfiguration?.actModeReasoningOverride
        : draft?.reasoningOverride
    const serviceTierOverride = taskId
        ? mode === "plan"
            ? apiConfiguration?.planModeServiceTierOverride
            : apiConfiguration?.actModeServiceTierOverride
        : draft?.serviceTierOverride
    const profileThinkingValue =
        supportsBudget && (profileReasoning?.thinkingBudget ?? 0) > 0
            ? "budget"
            : supportsEffort && profileReasoning?.effort && effortLevels.includes(profileReasoning.effort)
              ? `effort:${profileReasoning.effort}`
              : supportsEffort && thinking?.defaultEffort && effortLevels.includes(thinking.defaultEffort)
                ? `effort:${thinking.defaultEffort}`
                : ""
    const overrideValidation = reasoningOverride ? validateTaskReasoningOverride(reasoningOverride, thinking) : undefined
    const validOverride = overrideValidation?.valid ? overrideValidation.override : undefined
    // A stale override stays persisted for backend validation, but is not presented as a legal selection.
    const configuredThinkingValue =
        overrideValidation?.valid === false
            ? ""
            : validOverride?.kind === "effort"
              ? `effort:${validOverride.effort}`
              : validOverride?.kind === "budget"
                ? "budget"
                : profileThinkingValue
    const configuredBudget =
        validOverride?.kind === "budget"
            ? (validOverride.budgetTokens ?? 0)
            : configuredThinkingValue === "budget"
              ? (profileReasoning?.thinkingBudget ?? 0)
              : 0
    const configuredServiceTier =
        serviceTierOverride?.kind === "tier" ? serviceTierOverride.tier : resolveProfileServiceTier(profile)
    const [thinkingValue, setThinkingValue] = useState(configuredThinkingValue)
    const [budgetValue, setBudgetValue] = useState(String(configuredBudget))
    const thinkingLabel =
        thinkingValue === "budget"
            ? t("chatInput.runtime.budget")
            : thinkingValue.startsWith("effort:")
              ? thinkingEffortLabel(thinkingValue.slice("effort:".length), t)
              : t("chatInput.runtime.thinking")

    useEffect(() => setThinkingValue(configuredThinkingValue), [configuredThinkingValue])
    useEffect(() => setBudgetValue(String(configuredBudget)), [configuredBudget])

    if (!base || (!taskId && !draftRuntime)) return null

    const commit = async (settings: Partial<Settings>) => {
        if (!taskId) return
        setError(undefined)
        try {
            await updateTaskSettings(taskId, settings)
        } catch (caught) {
            setError({ kind: "rpc", detail: caught instanceof Error ? caught.message : undefined })
        }
    }

    const selectModel = async (model: string) => {
        setError(undefined)
        if (taskId) {
            await updateTaskSettings(taskId, mode === "plan" ? { planModeModelOverride: model } : { actModeModelOverride: model })
            return
        }
        draftRuntime?.selectModel(mode, base.id, model || undefined)
    }

    const updateThinking = (value: string) => {
        setThinkingValue(value)
        if (value === "budget") return
        const effort = value.slice("effort:".length)
        if (!taskId) {
            setError(undefined)
            draftRuntime?.selectReasoning(mode, base.id, { kind: "effort", effort })
            return
        }
        void commit(
            mode === "plan"
                ? { planModeReasoningOverrideKind: "effort", planModeReasoningOverrideEffort: effort }
                : { actModeReasoningOverrideKind: "effort", actModeReasoningOverrideEffort: effort },
        )
    }

    const commitBudget = () => {
        const budgetTokens = budgetValue.trim() === "" ? Number.NaN : Number(budgetValue)
        const validation = validateTaskReasoningOverride({ kind: "budget", budgetTokens }, thinking)
        if (!validation.valid) {
            setError({
                kind: "validation",
                error: validation.error,
                minimum: budgetBounds?.minimum,
                maximum: budgetBounds?.maximum,
                cannotDisable: budgetTokens === 0 && thinking?.canDisable === false,
                invalidBounds: thinking?.supported === true && thinking.mode === "budget" && !budgetBounds,
            })
            return
        }
        if (!taskId) {
            setError(undefined)
            draftRuntime?.selectReasoning(mode, base.id, { kind: "budget", budgetTokens })
            return
        }
        void commit(
            mode === "plan"
                ? { planModeReasoningOverrideKind: "budget", planModeThinkingBudgetTokens: budgetTokens }
                : { actModeReasoningOverrideKind: "budget", actModeThinkingBudgetTokens: budgetTokens },
        )
    }

    const updateServiceTier = (tier: OpenAiServiceTier) => {
        if (!taskId) {
            setError(undefined)
            draftRuntime?.selectServiceTier(mode, base.id, { kind: "tier", tier })
            return
        }
        void commit(
            mode === "plan"
                ? { planModeServiceTierOverrideKind: "tier", planModeServiceTierOverrideTier: tier }
                : { actModeServiceTierOverrideKind: "tier", actModeServiceTierOverrideTier: tier },
        )
    }

    const inherited = resolveProfileModelId(base, { defaultModelId: providerDefaultModelId })
    const models = Object.keys(options)
    return (
        <>
            <TaskModelControl
                disabled={taskLockStatus?.isLocked === true}
                inherited={inherited}
                key={`${taskId ?? "draft"}:${mode}:${base.id}:${catalogKey}`}
                models={models}
                onSelect={selectModel}
                override={override}
                refresh={modelRefresh}
                refreshFailed={Boolean(listingError)}
            />
            {(supportsEffort || supportsBudget) && (
                <div
                    className="flex h-[18.5px] min-w-[18.5px] max-w-full shrink-0 items-center justify-center"
                    data-chat-input-slot="thinking">
                    <Select onValueChange={updateThinking} value={thinkingValue}>
                        <Tooltip>
                            <TooltipContent side="top">
                                {t("chatInput.runtime.thinkingLabel", { label: thinkingLabel })}
                            </TooltipContent>
                            <TooltipTrigger asChild>
                                <div className="inline-flex h-[18.5px] min-w-[18.5px] max-w-full items-center">
                                    <SelectTrigger
                                        aria-label={t("chatInput.runtime.thinkingOverride")}
                                        className="chat-input-control-outline !h-[18.5px] inline-flex w-auto min-w-[18.5px] max-w-full cursor-pointer items-center justify-center gap-0 overflow-hidden rounded-sm border-0 bg-transparent px-1 py-0 text-center text-xs font-medium leading-[18px] text-foreground shadow-none hover:bg-toolbar-hover focus-visible:ring-0 @max-[310px]/composer:px-0"
                                        showIcon={false}
                                        size="sm">
                                        <BrainIcon
                                            aria-hidden="true"
                                            className="hidden size-[15px] text-foreground @max-[310px]/composer:block"
                                        />
                                        <span className="min-w-0 truncate @max-[310px]/composer:sr-only">
                                            <SelectValue placeholder={t("chatInput.runtime.thinking")} />
                                        </span>
                                    </SelectTrigger>
                                </div>
                            </TooltipTrigger>
                        </Tooltip>
                        <ComposerSelectMenu
                            aria-label={t("chatInput.runtime.thinkingOptions")}
                            className="min-w-28 [&_[role=option]:focus]:bg-[var(--composer-selection)] [&_[role=option]:focus]:text-foreground">
                            <ComposerMenuTitle>
                                {t(supportsBudget ? "chatInput.runtime.budgetTitle" : "chatInput.runtime.effortTitle")}
                            </ComposerMenuTitle>
                            {supportsEffort &&
                                effortLevels.map((effort) => (
                                    <SelectItem key={effort} value={`effort:${effort}`}>
                                        {thinkingEffortLabel(effort, t)}
                                    </SelectItem>
                                ))}
                            {supportsBudget && <SelectItem value="budget">{t("chatInput.runtime.budget")}</SelectItem>}
                        </ComposerSelectMenu>
                    </Select>
                    {thinkingValue === "budget" && supportsBudget && (
                        <input
                            aria-label={t("chatInput.runtime.thinkingBudget")}
                            className="w-20 min-w-0 rounded-sm border border-dropdown-border bg-input-background px-1 py-0.5 text-xs text-input-foreground"
                            max={maxBudget}
                            min={minBudget}
                            onBlur={commitBudget}
                            onChange={(event) => setBudgetValue(event.target.value)}
                            onKeyDown={(event) => {
                                if (event.key === "Enter") commitBudget()
                            }}
                            type="number"
                            value={budgetValue}
                        />
                    )}
                </div>
            )}
            {supportsServiceTier ? <TaskServiceTierControl onSelect={updateServiceTier} value={configuredServiceTier} /> : null}
            {error && (
                <span className="min-w-0 wrap-anywhere whitespace-normal text-[10px] text-error" role="status" title={error}>
                    {error}
                </span>
            )}
        </>
    )
}

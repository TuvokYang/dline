import { useApiProfiles } from "@components/settings/providers/useApiProfiles"
import { useProviderModelOptions } from "@components/settings/providers/useProviderModelOptions"
import { updateTaskSettings } from "@components/settings/utils/settingsHandlers"
import { Select, SelectItem, SelectTrigger, SelectValue } from "@components/ui/select"
import { Tooltip, TooltipContent, TooltipTrigger } from "@components/ui/tooltip"
import { useExtensionState } from "@context/ExtensionStateContext"
import { draftForProfile, useTaskDraftRuntime } from "@context/TaskDraftRuntimeContext"
import type { ApiProfile } from "@shared/proto/dline/profile"
import type { Settings } from "@shared/proto/dline/state"
import { resolveProfileModelId, resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import { taskModelId, withTaskModel } from "@shared/providers/task-model"
import { resolveThinkingBudgetBounds } from "@shared/providers/thinking-budget"
import type { OpenAiServiceTier } from "@shared/storage/types"
import {
    profileServiceTierEnabled,
    resolveProfileServiceTier,
    type TaskServiceTierOverride,
} from "@shared/task-provider-overrides"
import {
    resolveProfileReasoningConfig,
    resolveTaskThinkingConfig,
    type TaskReasoningOverride,
    validateTaskReasoningOverride,
} from "@shared/task-reasoning"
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
    const { apiConfiguration, taskLockStatus, mode, taskViewState } = useExtensionState()
    const { profiles, loaded, error: loadError } = useApiProfiles()
    const draftRuntime = useTaskDraftRuntime()

    const taskId = taskViewState?.taskId
    const profileId = mode === "plan" ? apiConfiguration?.planModeProfileId : apiConfiguration?.actModeProfileId
    const profileName = mode === "plan" ? apiConfiguration?.planModeProfile : apiConfiguration?.actModeProfile
    const binding = resolveProfileDisplayState({ profiles, loaded, error: loadError, profileId, profileName })
    const base = binding.kind === "selected" ? binding.profile : undefined
    if (!base || (!taskId && !draftRuntime)) return null
    const draft = taskId ? undefined : draftForProfile(draftRuntime?.drafts, mode, base.id)
    const plan = mode === "plan"
    const commit = async (settings: Partial<Settings>) => {
        if (taskId) await updateTaskSettings(taskId, settings)
    }
    return (
        <RuntimePicker
            base={base}
            disabled={taskLockStatus?.isLocked === true}
            key={`${taskId ?? "draft"}:${mode}:${base.id}:${base.provider}`}
            onModel={async (model) => {
                if (!taskId) return draftRuntime?.selectModel(mode, base.id, model || undefined)
                await commit(plan ? { planModeModelOverride: model } : { actModeModelOverride: model })
            }}
            onReasoning={async (reasoning) => {
                if (!taskId) return draftRuntime?.selectReasoning(mode, base.id, reasoning)
                if (reasoning.kind === "effort") {
                    await commit(
                        plan
                            ? { planModeReasoningOverrideKind: "effort", planModeReasoningOverrideEffort: reasoning.effort }
                            : { actModeReasoningOverrideKind: "effort", actModeReasoningOverrideEffort: reasoning.effort },
                    )
                } else {
                    await commit(
                        plan
                            ? { planModeReasoningOverrideKind: "budget", planModeThinkingBudgetTokens: reasoning.budgetTokens }
                            : { actModeReasoningOverrideKind: "budget", actModeThinkingBudgetTokens: reasoning.budgetTokens },
                    )
                }
            }}
            onTier={async (tier) => {
                if (!taskId) return draftRuntime?.selectServiceTier(mode, base.id, { kind: "tier", tier })
                await commit(
                    plan
                        ? { planModeServiceTierOverrideKind: "tier", planModeServiceTierOverrideTier: tier }
                        : { actModeServiceTierOverrideKind: "tier", actModeServiceTierOverrideTier: tier },
                )
            }}
            override={taskId ? taskModelId(apiConfiguration, mode) : draft?.modelOverride}
            reasoningOverride={
                taskId
                    ? plan
                        ? apiConfiguration?.planModeReasoningOverride
                        : apiConfiguration?.actModeReasoningOverride
                    : draft?.reasoningOverride
            }
            serviceTierOverride={
                taskId
                    ? plan
                        ? apiConfiguration?.planModeServiceTierOverride
                        : apiConfiguration?.actModeServiceTierOverride
                    : draft?.serviceTierOverride
            }
        />
    )
}

interface RuntimePickerProps {
    base: ApiProfile
    disabled?: boolean
    override?: string
    reasoningOverride?: TaskReasoningOverride
    serviceTierOverride?: TaskServiceTierOverride
    onModel: (id: string) => Promise<void>
    onReasoning: (value: { kind: "effort"; effort: string } | { kind: "budget"; budgetTokens: number }) => Promise<void>
    onTier: (tier: OpenAiServiceTier) => Promise<void>
    onInvalidBudget?: (invalid: boolean) => void
}

/** Model capabilities and controls are shared; the caller owns the destination of edits. */
export function RuntimePicker({
    base,
    disabled = false,
    override,
    reasoningOverride,
    serviceTierOverride,
    onModel,
    onReasoning,
    onTier,
    onInvalidBudget,
}: RuntimePickerProps) {
    const { t } = useUiTranslation()
    const [errorState, setError] = useState<RuntimeControlError>()
    const error = errorState ? runtimeControlErrorText(errorState, t) : undefined
    const {
        models: providerModels,
        defaultModelId: providerDefaultModelId,
        options,
        modelRefresh,
    } = useProviderModelOptions(base)
    const catalog = { models: providerModels, defaultModelId: providerDefaultModelId }
    const profile = withTaskModel(base, override, catalog)
    const { capabilities } = resolveProfileModelInfo(profile, catalog)
    const profileReasoning = resolveProfileReasoningConfig(profile, capabilities)
    const thinking = resolveTaskThinkingConfig(capabilities)
    const effortLevels = (thinking?.effortLevels ?? []).filter((effort) => thinking?.canDisable !== false || effort !== "none")
    const budgetBounds = thinking ? resolveThinkingBudgetBounds(thinking) : undefined
    const maxBudget = budgetBounds?.maximum
    const minBudget = thinking?.canDisable === false ? budgetBounds?.minimum : 0
    const supportsEffort = thinking?.mode === "effort" && effortLevels.length > 0
    const supportsBudget = thinking?.mode === "budget" && budgetBounds !== undefined
    const supportsServiceTier = profileServiceTierEnabled(profile)

    const profileDisabled = profileReasoning?.enableThinking === false && thinking?.canDisable !== false
    const profileThinkingValue = profileDisabled
        ? supportsEffort && effortLevels.includes("none")
            ? "effort:none"
            : ""
        : supportsBudget && (profileReasoning?.thinkingBudget ?? 0) > 0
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

    const commit = async (operation: Promise<void>) => {
        setError(undefined)
        try {
            await operation
        } catch (caught) {
            setError({ kind: "rpc", detail: caught instanceof Error ? caught.message : undefined })
        }
    }

    const selectModel = async (model: string) => {
        setError(undefined)
        await onModel(model)
    }

    const updateThinking = (value: string) => {
        setThinkingValue(value)
        if (value === "budget") {
            // The approval can be submitted without the budget input ever receiving focus.
            if (onInvalidBudget) commitBudget(budgetValue)
            return
        }
        void commit(onReasoning({ kind: "effort", effort: value.slice("effort:".length) }))
    }

    const commitBudget = (value: string) => {
        const budgetTokens = value.trim() === "" ? Number.NaN : Number(value)
        const validation = validateTaskReasoningOverride({ kind: "budget", budgetTokens }, thinking)
        onInvalidBudget?.(!validation.valid)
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
        void commit(onReasoning({ kind: "budget", budgetTokens }))
    }

    const updateServiceTier = (tier: OpenAiServiceTier) => void commit(onTier(tier))
    const inherited = resolveProfileModelId(base, { defaultModelId: providerDefaultModelId })
    const models = options.map(({ id }) => id)
    return (
        <>
            <TaskModelControl
                disabled={disabled}
                inherited={inherited}
                models={models}
                onSelect={selectModel}
                override={override}
                refresh={modelRefresh}
                refreshFailed={modelRefresh.result?.status === "failed"}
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
                            onBlur={() => commitBudget(budgetValue)}
                            onChange={(event) => {
                                const value = event.currentTarget.value
                                setBudgetValue(value)
                                if (onInvalidBudget) commitBudget(value)
                            }}
                            onKeyDown={(event) => {
                                if (event.key === "Enter") commitBudget(budgetValue)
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

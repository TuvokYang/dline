import type { ReasoningConfig } from "@shared/proto/dline/provider/common"
import {
    applyThinkingMode,
    type PersistentPreference,
    type ThinkingMode as ReasoningMode,
    resolveThinkingMode,
    selectableThinkingModes,
} from "@shared/providers/openai-thinking-mode"
import { resolveThinkingBudgetBounds } from "@shared/providers/thinking-budget"
import { VSCodeCheckbox } from "@vscode/webview-ui-toolkit/react"
import { memo, useCallback, useEffect, useMemo, useState } from "react"
import styled from "styled-components"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import type { UiTranslator } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { formatReasoningEffort } from "./utils/uiLabels"

const THUMB_SIZE = 16

const Container = styled.div`
	display: flex;
	flex-direction: column;
	gap: var(--profile-field-gap, 0.5rem);
`

const RangeInput = styled.input<{ $value: number; $min: number; $max: number }>`
	width: 100%;
	height: 8px;
	appearance: none;
	border-radius: 4px;
	outline: none;
	cursor: pointer;
	margin: 5px 0 0;
	padding: 0;
	background: ${(props) => {
        const span = props.$max - props.$min
        const percentage = span > 0 ? Math.max(0, Math.min(100, ((props.$value - props.$min) / span) * 100)) : 100
        return `linear-gradient(to right,
			var(--vscode-progressBar-background) 0%,
			var(--vscode-progressBar-background) ${percentage}%,
			var(--vscode-scrollbarSlider-background) ${percentage}%,
			var(--vscode-scrollbarSlider-background) 100%)`
    }};

	&::-webkit-slider-thumb {
		appearance: none;
		width: ${THUMB_SIZE}px;
		height: ${THUMB_SIZE}px;
		border-radius: 50%;
		background: var(--vscode-foreground);
		cursor: pointer;
		border: 0px solid var(--vscode-progressBar-background);
		box-shadow: 0 2px 4px rgba(0, 0, 0, 0.2);
	}

	&:focus {
		outline: none;
	}

	&:focus::-webkit-slider-thumb,
	&:hover::-webkit-slider-thumb {
		border-color: var(--vscode-progressBar-background);
		box-shadow: 0 2px 6px rgba(0, 0, 0, 0.3);
	}

	&:active::-webkit-slider-thumb {
		outline: none;
		border-color: var(--vscode-progressBar-background);
	}
`

type ThinkingMode = "effort" | "budget"

/** Sentinel for "leave the provider field unset", which cannot be an empty Select value. */
const DISPLAY_UNSET = "none"

/** One label per offered mode, so a new mode cannot silently render its key. */
function thinkingModeLabel(t: UiTranslator, offeredMode: string): string {
    switch (offeredMode) {
        case "none":
            return t("settings.ui.thinkingModeNone")
        case "persistent":
            return t("settings.ui.thinkingModePersistent")
        default:
            return t("settings.ui.thinkingModeEffort")
    }
}

interface ThinkingDisplayOption {
    value: string
    label: string
}

interface ThinkingControlProps {
    // === Data ===
    reasoningConfig?: ReasoningConfig
    onReasoningConfigUpdate: (config: ReasoningConfig) => void

    // === Display mode ===
    mode: "effort-only" | "budget-only" | "both"

    // === Display configuration ===
    effortOptions?: readonly string[]
    effortLabel?: string
    effortDescription?: string
    budgetLabel?: string
    maxBudget?: number
    /** Declared positive-budget lower bound; absence stays unknown and does not select a preference. */
    minBudget?: number
    defaultEnabled?: boolean
    defaultEffort?: string
    disableSupported?: boolean
    /** Offer the persistent reasoning mode when the model declares it. */
    persistentSupported?: boolean
    persistentPreference?: PersistentPreference
    /** Help text shown while persistent reasoning is selected. */
    persistentDescription?: string
    showModeSelector?: boolean
    modeSelectorLabel?: string
    modeSelectorOptions?: Array<{ value: ThinkingMode; label: string }>
    /** An empty controlled mode leaves an undeclared model unselected. */
    selectedMode?: ThinkingMode | ""
    /** Persist a manual mode and its cleared preferences in one Profile update. */
    onModeChange?: (mode: ThinkingMode, config: ReasoningConfig) => void

    // === Reasoning display, for providers that expose the choice ===
    displayOptions?: readonly ThinkingDisplayOption[]
    displayLabel?: string
    displayDescription?: string
}

/**
 * Unified thinking control component supporting effort-only, budget-only, and both modes.
 * Now data-driven: receives ReasoningConfig and returns updated config through callback.
 */
const ThinkingControl = ({
    reasoningConfig,
    onReasoningConfigUpdate,
    mode,
    effortOptions = [],
    effortLabel: customEffortLabel,
    effortDescription: customEffortDescription,
    budgetLabel: customBudgetLabel,
    maxBudget,
    minBudget,
    defaultEnabled = false,
    defaultEffort,
    disableSupported = true,
    persistentSupported = false,
    persistentPreference = "deadline",
    persistentDescription,
    showModeSelector = true,
    modeSelectorLabel: customModeSelectorLabel,
    modeSelectorOptions: customModeSelectorOptions,
    selectedMode,
    onModeChange,
    displayOptions,
    displayLabel: customDisplayLabel,
    displayDescription,
}: ThinkingControlProps) => {
    const { t } = useUiTranslation()
    const effortLabel = customEffortLabel ?? t("settings.ui.reasoningEffort")
    const effortDescription = customEffortDescription ?? t("settings.ui.effortHelp")
    const budgetLabel = customBudgetLabel ?? t("settings.ui.thinkingBudget")
    const modeSelectorLabel = customModeSelectorLabel ?? t("settings.ui.thinkingMode")
    const modeSelectorOptions = customModeSelectorOptions ?? [
        { value: "effort", label: t("settings.ui.effort") },
        { value: "budget", label: t("settings.ui.budget") },
    ]
    const displayLabel = customDisplayLabel ?? t("settings.ui.reasoningDisplay")
    const enableThinking = useMemo(() => {
        if (!disableSupported) return true
        const effort = reasoningConfig?.effort?.trim()
        const budget = reasoningConfig?.thinkingBudget
        if (effort === "none" || (mode === "budget-only" && budget === 0)) return false
        if (reasoningConfig?.enableThinking !== undefined) return reasoningConfig.enableThinking

        // Legacy preferences only activate the mode declared by the selected model.
        const hasEffort = mode !== "budget-only" && !!effort && effortOptions.includes(effort)
        const hasBudget = mode !== "effort-only" && budget !== undefined && Number.isSafeInteger(budget) && budget > 0
        return hasEffort || hasBudget || defaultEnabled
    }, [
        defaultEnabled,
        disableSupported,
        effortOptions,
        mode,
        reasoningConfig?.enableThinking,
        reasoningConfig?.effort,
        reasoningConfig?.thinkingBudget,
    ])

    const activeType = useMemo<ThinkingMode | "">(() => {
        if (selectedMode !== undefined) return selectedMode
        if (reasoningConfig?.thinkingBudget != null && reasoningConfig.thinkingBudget > 0) {
            return "budget"
        }
        return "effort"
    }, [reasoningConfig?.thinkingBudget, selectedMode])

    // Persistent reasoning replaces the enable/disable switch with one exclusive
    // mode choice, because the provider rejects effort and persistent together.
    const offeredThinkingModes = useMemo<ReasoningMode[]>(
        () =>
            selectableThinkingModes({
                ...(persistentSupported ? { persistentSupported: true } : {}),
                canDisable: disableSupported,
            }),
        [disableSupported, persistentSupported],
    )
    const persistentModeOffered = offeredThinkingModes.length > 0
    const activeThinkingMode = persistentModeOffered
        ? resolveThinkingMode(reasoningConfig, { persistentSupported: true, canDisable: disableSupported, persistentPreference })
        : undefined

    const effort = reasoningConfig?.effort
    const budget = reasoningConfig?.thinkingBudget ?? 0
    const selectableEfforts = useMemo(
        () => effortOptions.filter((value) => value.length > 0 && (disableSupported || value !== "none")),
        [disableSupported, effortOptions],
    )
    const selectedEffort =
        effort && selectableEfforts.includes(effort)
            ? effort
            : defaultEffort && selectableEfforts.includes(defaultEffort)
              ? defaultEffort
              : ""
    const bounds = resolveThinkingBudgetBounds({ minBudget, maxBudget })
    const minimum = bounds?.minimum ?? 1
    const maximum = bounds?.maximum
    const storedBudget =
        bounds && Number.isSafeInteger(budget) && budget >= minimum && (maximum === undefined || budget <= maximum)
            ? budget
            : undefined
    // Every update below rebuilds the whole config, so the current display has to be
    // carried through explicitly or changing the effort would silently clear it.
    const display = reasoningConfig?.display

    // Local state for budget slider
    const [localBudget, setLocalBudget] = useState(budget || 0)

    const handleEnableChange = useCallback(
        (checked: boolean) => {
            if (!checked && !disableSupported) {
                return
            }
            if (checked) {
                // Enable with default values based on mode
                const defaultMode = selectedMode ?? (mode === "budget-only" ? "budget" : "effort")
                onReasoningConfigUpdate({
                    enableThinking: true,
                    effort: defaultMode === "effort" && selectedEffort !== "none" ? selectedEffort || undefined : undefined,
                    thinkingBudget: defaultMode === "budget" ? storedBudget : undefined,
                    display,
                })
            } else {
                // Disable
                onReasoningConfigUpdate({
                    enableThinking: false,
                    effort: undefined,
                    thinkingBudget: undefined,
                    display,
                })
            }
        },
        [disableSupported, display, mode, onReasoningConfigUpdate, selectedEffort, selectedMode, storedBudget],
    )

    const handleEffortChange = useCallback(
        (value: string) => {
            if (!selectableEfforts.includes(value)) return
            onReasoningConfigUpdate({
                enableThinking: value !== "none",
                effort: value,
                thinkingBudget: undefined,
                display,
            })
        },
        [display, onReasoningConfigUpdate, selectableEfforts],
    )

    const handleBudgetSliderChange = useCallback(
        (event: React.ChangeEvent<HTMLInputElement>) => {
            const value = Number(event.target.value)
            if (!Number.isSafeInteger(value)) return
            const clampedValue = Math.max(minimum, maximum === undefined ? value : Math.min(value, maximum))
            setLocalBudget(clampedValue)
        },
        [minimum, maximum],
    )

    const handleBudgetSliderComplete = useCallback(() => {
        if (!Number.isSafeInteger(localBudget) || localBudget < minimum || (maximum !== undefined && localBudget > maximum))
            return
        onReasoningConfigUpdate({
            enableThinking: true,
            effort: undefined,
            thinkingBudget: localBudget,
            display,
        })
    }, [display, localBudget, maximum, minimum, onReasoningConfigUpdate])

    const handleModeChange = useCallback(
        (value: string) => {
            if (value !== "effort" && value !== "budget") return
            const newMode = value
            const config: ReasoningConfig = {
                enableThinking: true,
                effort: newMode === "effort" && selectedEffort !== "none" ? selectedEffort || undefined : undefined,
                thinkingBudget: newMode === "budget" ? storedBudget : undefined,
                display,
            }
            if (onModeChange) onModeChange(newMode, config)
            else onReasoningConfigUpdate(config)
        },
        [display, onModeChange, onReasoningConfigUpdate, selectedEffort, storedBudget],
    )

    const handleThinkingModeChange = useCallback(
        (value: string) => {
            if (value !== "none" && value !== "effort" && value !== "persistent") return
            onReasoningConfigUpdate(
                applyThinkingMode(value, reasoningConfig, selectedEffort || defaultEffort, persistentPreference),
            )
        },
        [defaultEffort, onReasoningConfigUpdate, persistentPreference, reasoningConfig, selectedEffort],
    )

    const handleDisplayChange = useCallback(
        (value: string) => {
            onReasoningConfigUpdate({
                ...reasoningConfig,
                display: value === DISPLAY_UNSET ? undefined : value,
            })
        },
        [reasoningConfig, onReasoningConfigUpdate],
    )

    // The Enable Thinking checkbox is the single visibility gate for all thinking detail controls.
    const showThinkingOptions = persistentModeOffered ? activeThinkingMode !== "none" : enableThinking
    const shouldShowEffort =
        showThinkingOptions &&
        selectableEfforts.length > 0 &&
        activeThinkingMode !== "persistent" &&
        (mode === "effort-only" || (mode === "both" && activeType === "effort"))
    const shouldShowBudget =
        showThinkingOptions &&
        bounds !== undefined &&
        activeThinkingMode !== "persistent" &&
        (mode === "budget-only" || (mode === "both" && activeType === "budget"))
    const shouldShowModeSelector = showThinkingOptions && mode === "both" && showModeSelector
    const shouldShowDisplaySelector = showThinkingOptions && (displayOptions?.length ?? 0) > 0

    // Sync local budget with config when external budget changes
    useEffect(() => {
        setLocalBudget(budget || 0)
    }, [budget])

    return (
        <div className="flex w-full min-w-0 flex-col gap-[var(--profile-field-gap,0.5rem)]">
            {persistentModeOffered ? (
                <div>
                    <Label className="text-xs font-medium">{t("settings.ui.thinkingMode")}</Label>
                    <Select onValueChange={handleThinkingModeChange} value={activeThinkingMode}>
                        <SelectTrigger aria-label={t("settings.ui.thinkingMode")} className="w-full mt-1">
                            <SelectValue placeholder={t("settings.ui.chooseThinkingMode")} />
                        </SelectTrigger>
                        <SelectContent>
                            {offeredThinkingModes.map((offeredMode) => (
                                <SelectItem key={offeredMode} value={offeredMode}>
                                    {thinkingModeLabel(t, offeredMode)}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                    {activeThinkingMode === "persistent" && persistentDescription && (
                        <p
                            style={{
                                fontSize: "12px",
                                marginTop: 3,
                                marginBottom: 0,
                                color: "var(--vscode-descriptionForeground)",
                            }}>
                            {persistentDescription}
                        </p>
                    )}
                </div>
            ) : (
                <VSCodeCheckbox
                    aria-label={t("settings.ui.enableThinking")}
                    checked={enableThinking}
                    disabled={!disableSupported}
                    onChange={(event) => {
                        const target = event.target as (EventTarget & { checked?: boolean }) | null
                        handleEnableChange(target?.checked === true)
                    }}>
                    {t("settings.ui.enableThinking")}
                </VSCodeCheckbox>
            )}

            {showThinkingOptions && (
                <>
                    {/* Mode Selector (only in 'both' mode) */}
                    {shouldShowModeSelector && (
                        <div>
                            <Label className="text-xs font-medium">{modeSelectorLabel}</Label>
                            <Select onValueChange={handleModeChange} value={activeType}>
                                <SelectTrigger aria-label={modeSelectorLabel} className="w-full mt-1">
                                    <SelectValue placeholder={t("settings.ui.chooseThinkingMode")} />
                                </SelectTrigger>
                                <SelectContent>
                                    {modeSelectorOptions.map((option) => (
                                        <SelectItem key={option.value} value={option.value}>
                                            {option.label}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                    )}

                    {/* Effort Selector */}
                    {shouldShowEffort && (
                        <div>
                            <Label className="text-xs font-medium">{effortLabel}</Label>
                            <Select onValueChange={handleEffortChange} value={selectedEffort}>
                                <SelectTrigger aria-label={effortLabel} className="w-full mt-1">
                                    <SelectValue placeholder={t("settings.ui.providerDefault")} />
                                </SelectTrigger>
                                <SelectContent>
                                    {selectableEfforts.map((opt) => (
                                        <SelectItem key={opt} value={opt}>
                                            {formatReasoningEffort(t, opt)}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                            {effortDescription && (
                                <p
                                    style={{
                                        fontSize: "12px",
                                        marginTop: 3,
                                        marginBottom: 0,
                                        color: "var(--vscode-descriptionForeground)",
                                    }}>
                                    {effortDescription}
                                </p>
                            )}
                        </div>
                    )}

                    {/* Reasoning Display Selector */}
                    {shouldShowDisplaySelector && displayOptions && (
                        <div>
                            <Label className="text-xs font-medium">{displayLabel}</Label>
                            <Select onValueChange={handleDisplayChange} value={display ?? DISPLAY_UNSET}>
                                <SelectTrigger className="w-full mt-1">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {displayOptions.map((option) => (
                                        <SelectItem key={option.value} value={option.value}>
                                            {option.label}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                            {displayDescription && (
                                <p
                                    style={{
                                        fontSize: "12px",
                                        marginTop: 3,
                                        marginBottom: 0,
                                        color: "var(--vscode-descriptionForeground)",
                                    }}>
                                    {displayDescription}
                                </p>
                            )}
                        </div>
                    )}

                    {/* Budget Slider */}
                    {shouldShowBudget && (
                        <div>
                            <Label className="text-xs font-medium">
                                {t("settings.ui.budgetValue", { label: budgetLabel, count: localBudget.toLocaleString() })}
                            </Label>
                            <Container>
                                {maximum !== undefined ? (
                                    <RangeInput
                                        $max={maximum}
                                        $min={minimum}
                                        $value={localBudget}
                                        aria-label={t("settings.ui.budgetAccessible", {
                                            label: budgetLabel,
                                            count: localBudget.toLocaleString(),
                                        })}
                                        aria-valuemax={maximum}
                                        aria-valuemin={minimum}
                                        aria-valuenow={localBudget}
                                        id="thinking-budget-slider"
                                        max={maximum}
                                        min={minimum}
                                        onChange={handleBudgetSliderChange}
                                        onMouseUp={handleBudgetSliderComplete}
                                        onTouchEnd={handleBudgetSliderComplete}
                                        step={1}
                                        type="range"
                                        value={localBudget}
                                    />
                                ) : (
                                    <input
                                        aria-label={budgetLabel}
                                        className="w-full"
                                        min={minimum}
                                        onBlur={handleBudgetSliderComplete}
                                        onChange={handleBudgetSliderChange}
                                        step={1}
                                        type="number"
                                        value={
                                            selectedMode !== undefined &&
                                            localBudget === 0 &&
                                            reasoningConfig?.thinkingBudget === undefined
                                                ? ""
                                                : localBudget
                                        }
                                    />
                                )}
                            </Container>
                        </div>
                    )}
                </>
            )}
        </div>
    )
}

export default memo(ThinkingControl)

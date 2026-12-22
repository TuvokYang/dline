import { ClaudeCodeProviderConfig } from "@shared/proto/dline/provider/claude_code"
import { buildEffectiveModelInfo } from "@shared/providers/effective-model-info"
import { inheritModelInfo } from "@shared/providers/model-inheritance"
import { resolveProfileModelId } from "@shared/providers/profile-model-info"
import type { ReactNode } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ModelInfoView } from "../common/ModelInfoView"
import { ModelSelector } from "../common/ModelSelector"
import { ProviderForm } from "../profile-ui/ProviderForm"
import ThinkingControl from "../ThinkingControl"
import { anthropicThinkingDisplayOptions } from "./anthropicThinkingDisplay"
import { ClaudeCodeOAuthControl } from "./ClaudeCodeOAuthControl"
import type { ApiProfile } from "./ProviderProfile"
import { useProviderModels } from "./useProviderModels"

interface ClaudeCodeProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    profile: ApiProfile
    onUpdate: (updates: Partial<ApiProfile>) => void
    capabilitySection?: ReactNode
}

/**
 * Claude Code provider settings.
 *
 * Claude Code is a subscription, so this panel owns an OAuth session rather
 * than an API key or a local CLI path.
 */
export const ClaudeCodeProvider = ({
    showModelOptions,
    isPopup,
    profile,
    onUpdate,
    capabilitySection,
}: ClaudeCodeProviderProps) => {
    const { t } = useUiTranslation()
    const {
        models: claudeCodeModels,
        defaultModelId: claudeCodeDefaultModelId,
        catalogRefresh,
    } = useProviderModels("claude-code", { openKey: showModelOptions ? profile.id : undefined })

    const pc = profile.claudeCode ?? ClaudeCodeProviderConfig.create()
    const modelId = resolveProfileModelId(profile, { defaultModelId: claudeCodeDefaultModelId })
    const baseModel = inheritModelInfo(
        modelId,
        profile.modelInfo?.id === modelId ? profile.modelInfo : claudeCodeModels[modelId],
        claudeCodeModels,
        "claude",
    )
    const modelInfo = buildEffectiveModelInfo(modelId, baseModel, { capabilities: pc.capabilities })

    // The request shape follows the model's declared thinking mode: an adaptive
    // model takes an effort level and rejects a token budget, and the reverse
    // holds for a budget model. Reading the mode keeps this panel from offering
    // a control whose value the request would have to discard.
    const thinking = modelInfo?.capabilities?.thinking
    const effortOptions = thinking?.effortLevels ?? []
    const thinkingSupported = thinking?.supported === true && modelInfo.capabilities?.supportsReasoning !== false
    const adaptiveThinkingSupported = thinkingSupported && thinking?.mode === "effort"
    const budgetThinkingSupported = thinkingSupported && thinking?.mode === "budget"
    const thinkingDisableSupported = thinking?.canDisable !== false

    return (
        <ProviderForm>
            <ClaudeCodeOAuthControl profileId={profile.id} />

            {showModelOptions && (
                <>
                    <ModelSelector
                        models={claudeCodeModels}
                        onChange={(e) => {
                            const v = (e.target as HTMLSelectElement).value
                            onUpdate({ modelId: v, modelInfo: claudeCodeModels[v] })
                        }}
                        refresh={catalogRefresh}
                        selectedModelId={modelId}
                    />
                    {/* Driven by catalog metadata rather than a model ID list, which
					    went stale as soon as the catalog changed. Both branches
					    offer the display choice, because it belongs to the thinking
					    block itself rather than to one of the two modes. */}
                    {(adaptiveThinkingSupported || budgetThinkingSupported) && (
                        <ThinkingControl
                            defaultEffort={thinking?.defaultEffort}
                            defaultEnabled={thinking?.defaultEnabled}
                            disableSupported={thinkingDisableSupported}
                            displayDescription={t("settings.ui.anthropic.displayHelp")}
                            displayLabel={t("settings.ui.thinkingDisplay")}
                            displayOptions={anthropicThinkingDisplayOptions(t)}
                            effortDescription={
                                thinkingDisableSupported
                                    ? t("settings.ui.anthropic.effortHelp")
                                    : t("settings.ui.anthropic.requiredHelp")
                            }
                            effortLabel={t("settings.ui.adaptiveThinking")}
                            effortOptions={effortOptions}
                            maxBudget={thinking?.maxBudget}
                            minBudget={thinking?.minBudget}
                            mode={adaptiveThinkingSupported ? "effort-only" : "budget-only"}
                            onReasoningConfigUpdate={(reasoning) => onUpdate({ claudeCode: { ...pc, reasoning } })}
                            reasoningConfig={pc.reasoning}
                            showModeSelector={false}
                        />
                    )}
                    {capabilitySection}

                    <ModelInfoView isPopup={isPopup} modelInfo={modelInfo} selectedModelId={modelId} />
                </>
            )}
        </ProviderForm>
    )
}

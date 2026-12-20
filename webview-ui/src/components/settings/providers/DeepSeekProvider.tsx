import type { ModelInfo } from "@shared/proto/dline/models"
import { ApiFormat, type ModelCapabilities, type ModelPricing, ServerTool } from "@shared/proto/dline/models/metadata"
import type { ReasoningConfig } from "@shared/proto/dline/provider/common"
import { BaseProviderConfig } from "@shared/proto/dline/provider/common"
import { resolveApiFormat } from "@shared/providers/api-format"
import { mergeCapabilities, mergePricing } from "@shared/providers/effective-model-info"
import { resolveProfileModelId, resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import { VSCodeCheckbox } from "@vscode/webview-ui-toolkit/react"
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ApiFormatSelector } from "../common/ApiFormatSelector"
import { ApiKeyField } from "../common/ApiKeyField"
import { ModelAutocomplete } from "../common/ModelAutocomplete"
import { ModelConfiguration } from "../common/ModelConfiguration"
import { ModelInfoView } from "../common/ModelInfoView"
import { ProviderForm } from "../profile-ui/ProviderForm"
import ReasoningEffortSelector from "../ReasoningEffortSelector"
import { resolveDeepSeekThinkingPreference } from "./deepseek-thinking"
import type { ApiProfile } from "./ProviderProfile"
import { ProviderWebToolsSettings } from "./ProviderWebToolsSettings"
import { usePendingProviderConfig } from "./usePendingProviderConfig"
import { useProviderModelOptions } from "./useProviderModelOptions"

/**
 * Props for the DeepSeekProvider component
 */
interface DeepSeekProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    imageControls?: ReactNode
    profile: ApiProfile
    onUpdate: (updates: Partial<ApiProfile>) => void
}

/**
 * The DeepSeek provider configuration component.
 * All data sourced from ApiProfile.
 * Reasoning effort stored in deepseek.
 */
export const DeepSeekProvider = ({ showModelOptions, isPopup, profile, onUpdate, imageControls }: DeepSeekProviderProps) => {
    const { t } = useUiTranslation()
    const propConfig = useMemo(() => profile.deepseek ?? BaseProviderConfig.create(), [profile.deepseek])
    const { config: pc, latest, publish } = usePendingProviderConfig(profile.id, propConfig)
    const updateProfile = useCallback(
        (updates: Partial<ApiProfile>) => {
            if (updates.deepseek) publish(updates.deepseek)
            onUpdate(updates)
        },
        [onUpdate, publish],
    )
    const configToUpdate = useCallback(() => latest(), [latest])
    const {
        models: deepSeekModels,
        defaultModelId: deepSeekDefaultModelId,
        options: deepSeekModelOptions,
        optionOrigins,
        modelRefresh,
    } = useProviderModelOptions({
        providerId: "deepseek",
        profileId: profile.id,
        listingEnabled: showModelOptions,
        baseUrl: profile.baseUrl,
        apiKey: profile.apiKey,
        selectedModelId: resolveProfileModelId(profile),
    })

    const modelId = resolveProfileModelId(profile, { defaultModelId: deepSeekDefaultModelId })
    const modelDefaults: ModelInfo =
        deepSeekModels[modelId] ?? (profile.modelInfo?.id === modelId ? profile.modelInfo : ({ id: modelId } as ModelInfo))
    const modelInfo: ModelInfo = resolveProfileModelInfo(profile, {
        models: deepSeekModels,
        defaultModelId: deepSeekDefaultModelId,
    })
    const selectedApiFormat = resolveApiFormat(pc.apiFormat, modelInfo, ApiFormat.OPENAI_CHAT)
    const hostedWebSearchAvailable =
        modelInfo.capabilities?.tools?.includes(ServerTool.WEB_SEARCH) === true &&
        (selectedApiFormat === ApiFormat.OPENAI_RESPONSES || selectedApiFormat === ApiFormat.ANTHROPIC_CHAT)

    const reasoningConfig = profile.deepseek?.reasoning
    const thinking = modelInfo.capabilities?.thinking
    const thinkingPreference = resolveDeepSeekThinkingPreference(
        reasoningConfig,
        thinking,
        modelInfo.capabilities?.supportsReasoning,
    )
    const { supported: supportsThinking, effortLevels, profileEffort, defaultEffort } = thinkingPreference
    const configuredEnabled = thinkingPreference.enabled
    const [enableThinking, setEnableThinking] = useState(configuredEnabled)
    const savedEffortRef = useRef<string>(effortLevels.includes(profileEffort) ? profileEffort : defaultEffort)

    useEffect(() => {
        setEnableThinking(configuredEnabled)
    }, [configuredEnabled])

    const persistReasoning = (reasoning: ReasoningConfig) => {
        const base = configToUpdate()
        updateProfile({ deepseek: { ...base, reasoning } })
    }

    const handleCapabilitiesUpdate = (updates: Partial<ModelCapabilities>) => {
        const base = configToUpdate()
        updateProfile({ deepseek: { ...base, capabilities: mergeCapabilities(base.capabilities, updates) } })
    }

    const handlePricingUpdate = (updates: Partial<ModelPricing>) => {
        const base = configToUpdate()
        updateProfile({ deepseek: { ...base, pricing: mergePricing(base.pricing, updates) } })
    }

    const persistEffort = (value: string) => {
        if (!effortLevels.includes(value)) return
        savedEffortRef.current = value
        persistReasoning({
            enableThinking: value !== "none",
            effort: value,
        })
    }

    return (
        <ProviderForm>
            <ApiKeyField
                initialValue={profile.apiKey}
                onChange={(value) => onUpdate({ apiKey: value })}
                providerName="DeepSeek"
                signupUrl="https://www.deepseek.com/"
            />

            {showModelOptions && (
                <>
                    <ModelAutocomplete
                        models={deepSeekModelOptions}
                        onChange={(newModelId) => {
                            // Only catalog entries carry metadata; a discovered id keeps
                            // the profile's existing model info untouched.
                            const nextModel = deepSeekModels[newModelId]
                            const base = configToUpdate()
                            updateProfile({
                                modelId: newModelId,
                                ...(nextModel ? { modelInfo: nextModel } : {}),
                                deepseek: {
                                    ...base,
                                    apiFormat: resolveApiFormat(base.apiFormat, nextModel, ApiFormat.OPENAI_CHAT),
                                },
                            })
                        }}
                        optionOrigins={optionOrigins}
                        placeholder={t("settings.ui.searchCustomModel")}
                        refresh={modelRefresh}
                        selectedModelId={modelId}
                    />

                    <ApiFormatSelector
                        apiFormats={modelInfo?.apiFormats}
                        fallbackApiFormat={ApiFormat.OPENAI_CHAT}
                        onChange={(apiFormat) => {
                            const base = configToUpdate()
                            updateProfile({ deepseek: { ...base, apiFormat } })
                        }}
                        selectedApiFormat={selectedApiFormat}
                    />

                    {supportsThinking ? (
                        <div className="flex min-w-0 flex-col gap-1">
                            <div className="flex">
                                <VSCodeCheckbox
                                    checked={enableThinking}
                                    disabled={thinking?.canDisable === false}
                                    onChange={(event) => {
                                        const target = event.target as (EventTarget & { checked?: boolean }) | null
                                        const checked = target?.checked === true
                                        if (!checked && thinking?.canDisable === false) return
                                        const prevEffort = effortLevels.includes(profileEffort)
                                            ? profileEffort
                                            : effortLevels.includes(savedEffortRef.current)
                                              ? savedEffortRef.current
                                              : defaultEffort
                                        setEnableThinking(checked)
                                        if (checked) {
                                            savedEffortRef.current = prevEffort
                                            persistReasoning({
                                                enableThinking: true,
                                                ...(prevEffort ? { effort: prevEffort } : {}),
                                            })
                                        } else {
                                            persistReasoning({ enableThinking: false })
                                        }
                                    }}>
                                    {t("settings.ui.enableThinking")}
                                </VSCodeCheckbox>
                            </div>
                            {enableThinking && (
                                <ReasoningEffortSelector
                                    allowedEfforts={effortLevels}
                                    defaultEffort={defaultEffort}
                                    description={t("settings.ui.deepseekThinkingHelp")}
                                    label={t("settings.ui.thinkingLevel")}
                                    onReasoningEffortChange={persistEffort}
                                    reasoningEffort={profileEffort}
                                />
                            )}
                        </div>
                    ) : null}

                    <ModelConfiguration
                        apiFormat={selectedApiFormat}
                        capabilities={pc.capabilities}
                        capabilityControls={
                            <>
                                <ProviderWebToolsSettings
                                    hostedAvailable={hostedWebSearchAvailable}
                                    onChange={(webToolsMode) => onUpdate({ webToolsMode })}
                                    value={profile.webToolsMode}
                                />
                                {imageControls}
                            </>
                        }
                        defaults={modelDefaults}
                        fields={{
                            capabilities: ["contextWindow", "maxTokens", "supportsTools"],
                            pricing: ["inputPrice", "outputPrice", "cacheWritesPrice", "cacheReadsPrice"],
                        }}
                        fixedPricingShape="timeOfDay"
                        key={`${profile.id}:${modelId}`}
                        onCapabilitiesUpdate={handleCapabilitiesUpdate}
                        onPricingReset={() => updateProfile({ deepseek: { ...configToUpdate(), pricing: undefined } })}
                        onPricingUpdate={handlePricingUpdate}
                        peakOffPeakLabels={true}
                        pricing={pc.pricing}
                    />

                    <ModelInfoView
                        apiFormat={selectedApiFormat}
                        isPopup={isPopup}
                        modelInfo={modelInfo}
                        peakOffPeakLabels={true}
                        selectedModelId={modelId}
                    />
                </>
            )}
        </ProviderForm>
    )
}

import type { ModelInfo } from "@shared/proto/dline/models"
import { ApiFormat, type ModelCapabilities, type ModelPricing, ServerTool } from "@shared/proto/dline/models/metadata"
import type { BaseProviderConfig } from "@shared/proto/dline/provider/common"
import { resolveApiFormat } from "@shared/providers/api-format"
import { mergeCapabilities, mergePricing } from "@shared/providers/effective-model-info"
import { hasBands } from "@shared/providers/pricing-shape"
import { resolveProfileModelId, resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import { isServerToolEnabled } from "@shared/providers/server-tool-switches"
import type { ReactNode } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ApiFormatSelector } from "../common/ApiFormatSelector"
import { ModelAutocomplete } from "../common/ModelAutocomplete"
import { ModelConfiguration } from "../common/ModelConfiguration"
import { ModelInfoView } from "../common/ModelInfoView"
import { ProfileSection } from "../profile-ui"
import ThinkingControl from "../ThinkingControl"
import type { ApiProfile } from "./ProviderProfile"
import { ProviderWebToolsSettings } from "./ProviderWebToolsSettings"
import { useProviderModelOptions } from "./useProviderModelOptions"

const DEFAULT_XAI_API_FORMATS: ApiFormat[] = [ApiFormat.OPENAI_RESPONSES, ApiFormat.OPENAI_CHAT]

export interface XaiModelSettingsProps {
    readonly providerId: "xai" | "xai-grok"
    readonly configKey: "xai" | "xaiGrok"
    readonly config: BaseProviderConfig
    readonly configToUpdate: () => BaseProviderConfig
    readonly showPricing: boolean
    readonly listingEnabled: boolean
    readonly isPopup?: boolean
    readonly imageControls?: ReactNode
    readonly profile: ApiProfile
    readonly onUpdate: (updates: Partial<ApiProfile>) => void
}

/**
 * Shared Grok model selector, protocol selector, thinking controls and
 * capability overrides reused by both API-key `xai` and subscription `xai-grok`.
 */
export const XaiModelSettings = ({
    providerId,
    configKey,
    config,
    configToUpdate,
    showPricing,
    listingEnabled,
    isPopup,
    imageControls,
    profile,
    onUpdate,
}: XaiModelSettingsProps) => {
    const { t } = useUiTranslation()
    const {
        models,
        defaultModelId,
        options: modelOptions,
        optionOrigins,
        modelRefresh,
    } = useProviderModelOptions({
        providerId,
        profileId: profile.id,
        listingEnabled,
        ...(providerId === "xai" ? { baseUrl: profile.baseUrl, apiKey: profile.apiKey } : {}),
        selectedModelId: resolveProfileModelId(profile),
    })

    const updateConfig = (nextConfig: BaseProviderConfig, extra: Partial<ApiProfile> = {}) => {
        onUpdate({
            ...extra,
            [configKey]: nextConfig,
        })
    }

    const modelId = resolveProfileModelId(profile, { defaultModelId })
    const modelDefaults: ModelInfo =
        models[modelId] ?? (profile.modelInfo?.id === modelId ? profile.modelInfo : ({ id: modelId } as ModelInfo))
    const modelInfo = resolveProfileModelInfo(
        { ...profile, [configKey]: config },
        {
            models,
            defaultModelId,
        },
    )
    const apiFormats = modelInfo.apiFormats?.length ? modelInfo.apiFormats : DEFAULT_XAI_API_FORMATS
    const selectedApiFormat = resolveApiFormat(config.apiFormat, { apiFormats }, ApiFormat.OPENAI_RESPONSES)
    const hostedWebSearchAvailable =
        modelInfo.capabilities?.tools?.includes(ServerTool.WEB_SEARCH) === true &&
        isServerToolEnabled(ServerTool.WEB_SEARCH, config.disabledServerTools) &&
        selectedApiFormat === ApiFormat.OPENAI_RESPONSES

    const thinking = modelInfo.capabilities?.thinking
    const effortSupported =
        modelInfo.capabilities?.supportsReasoning !== false &&
        thinking?.supported === true &&
        thinking.mode === "effort" &&
        (thinking.effortLevels?.length ?? 0) > 0

    const handleModelChange = (newModelId: string) => {
        const nextModel = models[newModelId]
        const nextFormats = nextModel?.apiFormats?.length ? nextModel.apiFormats : DEFAULT_XAI_API_FORMATS
        const base = configToUpdate()
        updateConfig(
            {
                ...base,
                apiFormat: resolveApiFormat(base.apiFormat, { apiFormats: nextFormats }, ApiFormat.OPENAI_RESPONSES),
            },
            {
                modelId: newModelId,
                modelInfo: nextModel,
            },
        )
    }

    const handleCapabilitiesUpdate = (updates: Partial<ModelCapabilities>) => {
        const base = configToUpdate()
        updateConfig({ ...base, capabilities: mergeCapabilities(base.capabilities, updates) })
    }

    const handlePricingUpdate = (updates: Partial<ModelPricing>) => {
        const base = configToUpdate()
        updateConfig({
            ...base,
            pricing: mergePricing(base.pricing, updates),
            ...(hasBands(updates) ? { pricingTiersEnabled: true } : {}),
        })
    }

    const handleDisabledServerToolsUpdate = (disabledServerTools: ServerTool[]) => {
        updateConfig({ ...configToUpdate(), disabledServerTools })
    }

    return (
        <>
            <ProfileSection>
                <ModelAutocomplete
                    label={t("settings.ui.model")}
                    models={modelOptions}
                    onChange={handleModelChange}
                    optionOrigins={optionOrigins}
                    placeholder={t("settings.ui.searchModel")}
                    refresh={modelRefresh}
                    selectedModelId={modelId}
                />

                <ApiFormatSelector
                    apiFormats={apiFormats}
                    fallbackApiFormat={ApiFormat.OPENAI_RESPONSES}
                    onChange={(apiFormat) => updateConfig({ ...configToUpdate(), apiFormat })}
                    selectedApiFormat={selectedApiFormat}
                />

                {effortSupported && (
                    <ThinkingControl
                        defaultEffort={thinking?.defaultEffort}
                        defaultEnabled={thinking?.defaultEnabled}
                        disableSupported={thinking?.canDisable !== false}
                        effortOptions={thinking?.effortLevels}
                        mode="effort-only"
                        onReasoningConfigUpdate={(reasoning) => updateConfig({ ...configToUpdate(), reasoning })}
                        reasoningConfig={config.reasoning}
                        showModeSelector={false}
                    />
                )}
            </ProfileSection>

            <ModelConfiguration
                apiFormat={selectedApiFormat}
                capabilities={config.capabilities}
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
                disabledServerTools={config.disabledServerTools}
                fields={{
                    capabilities: [
                        "contextWindow",
                        "maxTokens",
                        "supportsImages",
                        "hostedWebSearch",
                        "supportsPromptCache",
                        "supportsTools",
                        "temperature",
                    ],
                    ...(showPricing ? { pricing: ["inputPrice", "outputPrice", "cacheReadsPrice", "pricingTiers"] } : {}),
                }}
                key={`${profile.id}:${modelId}`}
                onCapabilitiesUpdate={handleCapabilitiesUpdate}
                onDisabledServerToolsUpdate={handleDisabledServerToolsUpdate}
                onPricingUpdate={handlePricingUpdate}
                pricing={showPricing ? config.pricing : undefined}
                {...(showPricing
                    ? {
                          onPricingReset: () =>
                              updateConfig({ ...configToUpdate(), pricing: undefined, pricingTiersEnabled: undefined }),
                          pricingTiersEnabled: config.pricingTiersEnabled === true,
                          tiersEditable: true,
                      }
                    : {})}
            />

            <ModelInfoView apiFormat={selectedApiFormat} isPopup={isPopup} modelInfo={modelInfo} selectedModelId={modelId} />
        </>
    )
}

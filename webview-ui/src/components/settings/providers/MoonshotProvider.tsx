import type { ModelInfo } from "@shared/proto/dline/models"
import { ApiFormat, type ModelCapabilities, type ModelPricing } from "@shared/proto/dline/models/metadata"
import type { ReasoningConfig } from "@shared/proto/dline/provider/common"
import { MoonshotProviderConfig } from "@shared/proto/dline/provider/moonshot"
import { resolveApiFormat } from "@shared/providers/api-format"
import { mergeCapabilities, mergePricing } from "@shared/providers/effective-model-info"
import { resolveProfileCatalogKey, resolveProfileModelId, resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import { MOONSHOT_MAINLAND_CATALOG, resolvePrimaryCatalogKey } from "@shared/providers/provider-catalog-key"
import { type FormEvent, type ReactNode, useCallback, useMemo } from "react"
import { LocalizedDropdown, LocalizedOption } from "@/components/common/LocalizedDropdown"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ApiFormatSelector } from "../common/ApiFormatSelector"
import { ApiKeyField } from "../common/ApiKeyField"
import { ModelAutocomplete } from "../common/ModelAutocomplete"
import { ModelConfiguration } from "../common/ModelConfiguration"
import { ModelInfoView } from "../common/ModelInfoView"
import { DropdownContainer } from "../common/ModelSelector"
import { ProviderForm } from "../profile-ui/ProviderForm"
import ReasoningEffortSelector from "../ReasoningEffortSelector"
import type { ApiProfile } from "./ProviderProfile"
import { ProviderWebToolsSettings } from "./ProviderWebToolsSettings"
import { usePendingProviderConfig } from "./usePendingProviderConfig"
import { useProviderModelOptions } from "./useProviderModelOptions"
import { useProviderModels } from "./useProviderModels"

const MOONSHOT_API_LINES = ["international", "china"] as const
type MoonshotApiLine = (typeof MOONSHOT_API_LINES)[number]

interface MoonshotProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    imageControls?: ReactNode
    profile: ApiProfile
    onUpdate: (updates: Partial<ApiProfile>) => void
}

/**
 * Moonshot AI (Kimi) provider configuration. The API line selects the regional
 * endpoint and its model catalog; the protocol and reasoning effort are stored
 * in the Moonshot provider config.
 */
export const MoonshotProvider = ({ showModelOptions, isPopup, imageControls, profile, onUpdate }: MoonshotProviderProps) => {
    const { t } = useUiTranslation()
    const propConfig = useMemo(() => profile.moonshot ?? MoonshotProviderConfig.create(), [profile.moonshot])
    const { config: pc, latest, publish } = usePendingProviderConfig(profile.id, propConfig)
    const updateProfile = useCallback(
        (updates: Partial<ApiProfile>) => {
            if (updates.moonshot) publish(updates.moonshot)
            onUpdate(updates)
        },
        [onUpdate, publish],
    )
    const configToUpdate = useCallback(() => latest(), [latest])

    const apiLine: MoonshotApiLine = pc.moonshotApiLine === "china" ? "china" : "international"
    const {
        models: moonshotModels,
        defaultModelId: moonshotDefaultModelId,
        options: moonshotModelOptions,
        optionOrigins,
        modelRefresh,
    } = useProviderModelOptions({
        providerId: resolveProfileCatalogKey(profile),
        profileId: profile.id,
        listingEnabled: showModelOptions,
        baseUrl: profile.baseUrl,
        apiKey: profile.apiKey,
        selectedModelId: resolveProfileModelId(profile),
    })

    // A region change swaps the catalog. The option has exactly two values, so
    // the catalog being entered is the one this Profile does not read now.
    const otherCatalog = useProviderModels(
        apiLine === "china" ? resolvePrimaryCatalogKey(profile.provider) : MOONSHOT_MAINLAND_CATALOG,
    )
    const modelId = resolveProfileModelId(profile, { defaultModelId: moonshotDefaultModelId })
    const modelDefaults: ModelInfo =
        moonshotModels[modelId] ?? (profile.modelInfo?.id === modelId ? profile.modelInfo : ({ id: modelId } as ModelInfo))
    const modelInfo = resolveProfileModelInfo(profile, { models: moonshotModels, defaultModelId: moonshotDefaultModelId })
    const selectedApiFormat = resolveApiFormat(pc.apiFormat, modelInfo, ApiFormat.OPENAI_CHAT)

    const thinking = modelInfo.capabilities?.thinking
    const effortLevels =
        modelInfo.capabilities?.supportsReasoning !== false && thinking?.supported === true && thinking.mode === "effort"
            ? (thinking.effortLevels ?? [])
            : []
    const defaultEffort = thinking?.defaultEffort ?? effortLevels[0] ?? ""
    const profileEffort = pc.reasoning?.effort?.trim().toLowerCase() ?? ""

    const changeApiLine = (line: string) => {
        const nextLine: MoonshotApiLine = line === "china" ? "china" : "international"
        if (nextLine === apiLine) return
        const base = configToUpdate()
        // A selection the new endpoint does not serve would be sent as-is and
        // answered with an error. Fall back to that catalog's default.
        const fallbackId = otherCatalog.models[modelId] ? modelId : otherCatalog.defaultModelId
        updateProfile({
            moonshot: { ...base, moonshotApiLine: nextLine },
            modelId: fallbackId,
            modelInfo: otherCatalog.models[fallbackId],
        })
    }

    const handleCapabilitiesUpdate = (updates: Partial<ModelCapabilities>) => {
        const base = configToUpdate()
        updateProfile({ moonshot: { ...base, capabilities: mergeCapabilities(base.capabilities, updates) } })
    }

    const handlePricingUpdate = (updates: Partial<ModelPricing>) => {
        const base = configToUpdate()
        updateProfile({ moonshot: { ...base, pricing: mergePricing(base.pricing, updates) } })
    }

    const persistEffort = (value: string) => {
        if (!effortLevels.includes(value)) return
        const base = configToUpdate()
        const reasoning: ReasoningConfig = { ...base.reasoning, enableThinking: true, effort: value }
        updateProfile({ moonshot: { ...base, reasoning } })
    }

    return (
        <ProviderForm>
            <DropdownContainer className="dropdown-container" style={{ position: "inherit" }}>
                <label htmlFor="moonshot-api-line">
                    <span style={{ fontWeight: 500, marginTop: 5 }}>{t("settings.ui.moonshot.apiLine")}</span>
                </label>
                <LocalizedDropdown
                    id="moonshot-api-line"
                    onChange={(e: Event | FormEvent<HTMLElement>) => changeApiLine((e.target as HTMLSelectElement).value)}
                    selectedLabel={
                        apiLine === "china" ? t("settings.ui.moonshot.chinaApi") : t("settings.ui.moonshot.internationalApi")
                    }
                    style={{ minWidth: 130, position: "relative" }}
                    value={apiLine}>
                    {MOONSHOT_API_LINES.map((line) => (
                        <LocalizedOption
                            key={line}
                            label={
                                line === "china" ? t("settings.ui.moonshot.chinaApi") : t("settings.ui.moonshot.internationalApi")
                            }
                            value={line}
                        />
                    ))}
                </LocalizedDropdown>
            </DropdownContainer>
            <p style={{ fontSize: "12px", marginTop: 3, color: "var(--vscode-descriptionForeground)" }}>
                {t("settings.ui.moonshot.locationHelp")}
            </p>
            <ApiKeyField
                initialValue={profile.apiKey}
                onChange={(value) => onUpdate({ apiKey: value })}
                providerName="Moonshot"
                signupUrl={
                    apiLine === "china"
                        ? "https://platform.moonshot.cn/console/api-keys"
                        : "https://platform.moonshot.ai/console/api-keys"
                }
            />
            {showModelOptions && (
                <>
                    <ModelAutocomplete
                        models={moonshotModelOptions}
                        onChange={(newModelId) => {
                            // Only catalog entries carry metadata; a discovered id keeps
                            // the profile's existing model info untouched.
                            const nextModel = moonshotModels[newModelId]
                            const base = configToUpdate()
                            updateProfile({
                                modelId: newModelId,
                                ...(nextModel ? { modelInfo: nextModel } : {}),
                                moonshot: {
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
                        apiFormats={modelInfo.apiFormats}
                        fallbackApiFormat={ApiFormat.OPENAI_CHAT}
                        onChange={(apiFormat) => {
                            const base = configToUpdate()
                            updateProfile({ moonshot: { ...base, apiFormat } })
                        }}
                        selectedApiFormat={selectedApiFormat}
                    />

                    {effortLevels.length > 0 ? (
                        <ReasoningEffortSelector
                            allowedEfforts={effortLevels}
                            defaultEffort={defaultEffort}
                            description={t("settings.ui.moonshot.reasoningHelp")}
                            label={t("settings.ui.thinkingLevel")}
                            onReasoningEffortChange={persistEffort}
                            reasoningEffort={profileEffort}
                        />
                    ) : null}

                    <ModelConfiguration
                        apiFormat={selectedApiFormat}
                        capabilities={pc.capabilities}
                        capabilityControls={
                            <>
                                <ProviderWebToolsSettings
                                    hostedAvailable={false}
                                    onChange={(webToolsMode) => onUpdate({ webToolsMode })}
                                    value={profile.webToolsMode}
                                />
                                {imageControls}
                            </>
                        }
                        defaults={modelDefaults}
                        fields={{
                            capabilities: ["contextWindow", "maxTokens", "supportsTools"],
                            pricing: ["inputPrice", "outputPrice", "cacheReadsPrice"],
                        }}
                        key={`${profile.id}:${modelId}`}
                        onCapabilitiesUpdate={handleCapabilitiesUpdate}
                        onPricingReset={() => updateProfile({ moonshot: { ...configToUpdate(), pricing: undefined } })}
                        onPricingUpdate={handlePricingUpdate}
                        pricing={pc.pricing}
                    />

                    <ModelInfoView
                        apiFormat={selectedApiFormat}
                        isPopup={isPopup}
                        modelInfo={modelInfo}
                        selectedModelId={modelId}
                    />
                </>
            )}
        </ProviderForm>
    )
}

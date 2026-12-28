import { openAiModelInfoSaneDefaults } from "@shared/api"
import { ApiFormat, type ModelCapabilities, type ModelPricing, ServerTool } from "@shared/proto/dline/models/metadata"
import type { ImageGenerationProfile } from "@shared/proto/dline/profile"
import { OpenAiProviderConfig } from "@shared/proto/dline/provider/openai"
import { openAiEndpointToApiFormat, resolveApiFormat } from "@shared/providers/api-format"
import {
    buildEffectiveModelInfo,
    editCapabilities,
    mergeCapabilities,
    mergePricing,
} from "@shared/providers/effective-model-info"
import { selectedDeclaration } from "@shared/providers/model-declaration"
import { resolveSearchModel, withSearchChoice } from "@shared/providers/model-web-search"
import { resolveOpenAIProviderModel } from "@shared/providers/openai-model-info"
import { hasBands } from "@shared/providers/pricing-shape"
import { resolveProfileModelId } from "@shared/providers/profile-model-info"
import { isServerToolEnabled, withServerToolSwitch } from "@shared/providers/server-tool-switches"
import { VSCodeCheckbox } from "@vscode/webview-ui-toolkit/react"
import { useCallback, useId, useMemo, useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ApiFormatSelector } from "../common/ApiFormatSelector"
import { ApiKeyField } from "../common/ApiKeyField"
import { BaseUrlField } from "../common/BaseUrlField"
import { CustomHeaders } from "../common/CustomHeaders"
import { DebouncedTextField } from "../common/DebouncedTextField"
import { ModelAutocomplete } from "../common/ModelAutocomplete"
import { ModelConfiguration } from "../common/ModelConfiguration"
import { ModelInfoView } from "../common/ModelInfoView"
import OpenAIServiceTierSelector from "../OpenAIServiceTierSelector"
import { ProfileField, ProfileNotice, ProfileSection } from "../profile-ui"
import { ProviderForm } from "../profile-ui/ProviderForm"
import ThinkingControl from "../ThinkingControl"
import { ImageSourceSettings } from "./ImageSourceSettings"
import { getModelCompatibilityNotice } from "./modelCompatibilityNotice"
import type { ApiProfile } from "./ProviderProfile"
import { ProviderWebToolsSettings } from "./ProviderWebToolsSettings"
import { usePendingProviderConfig } from "./usePendingProviderConfig"
import { useProviderModelOptions } from "./useProviderModelOptions"

interface OpenAIProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    profile: ApiProfile
    imageProfiles?: readonly ImageGenerationProfile[]
    onUpdate: (updates: Partial<ApiProfile>) => void
}

const CUSTOM_OPENAI_API_FORMATS = [ApiFormat.OPENAI_CHAT, ApiFormat.OPENAI_RESPONSES]

function getOpenAiConfig(profile: ApiProfile): OpenAiProviderConfig {
    return profile.openai ?? OpenAiProviderConfig.create({ streamIncludeUsage: true })
}

/** Unified OpenAI API-key provider for official and custom OpenAI-compatible models. */
export const OpenAIProvider = ({
    showModelOptions,
    isPopup,
    profile,
    imageProfiles,
    onUpdate: onUpdateProfile,
}: OpenAIProviderProps) => {
    const { t } = useUiTranslation()
    // Every field below rebuilds the whole config from `pc`. Debounced inputs
    // commit on independent timers, so without this the second commit would
    // rebuild from a prop that has not yet received the first one.
    // A stable reference per profile lets the hook tell renders apart.
    const propConfig = useMemo(() => getOpenAiConfig(profile), [profile])
    const { config: pc, latest, publish } = usePendingProviderConfig(profile.id, propConfig)
    const onUpdate = useCallback(
        (updates: Partial<ApiProfile>) => {
            if (updates.openai) {
                publish(updates.openai)
            }
            onUpdateProfile(updates)
        },
        [onUpdateProfile, publish],
    )
    /**
     * Base config for an update that replaces the whole provider config.
     *
     * Callers spread this and override the field they own. Reading the newest
     * published config rather than this render's prop keeps a field committed
     * moments earlier, whose save has not been echoed back yet, from being
     * rebuilt away.
     */
    const configToUpdate = useCallback(() => latest(), [latest])
    const fieldId = useId()
    const customModelFieldId = `${fieldId}-custom-model-id`
    const [customUrlToggle, setCustomUrlToggle] = useState<{ profileId: string; enabled: boolean }>()
    const customUrlEnabled = customUrlToggle?.profileId === profile.id ? customUrlToggle.enabled : !!profile.baseUrl
    const { models, defaultModelId, options: modelOptions, optionOrigins, modelRefresh } = useProviderModelOptions(profile)
    // The user owns this switch. Deriving it from catalog membership would flip
    // it on for any id that only the provider's listing returned, and the
    // resulting custom-model metadata would then mask the catalog's own
    // capabilities, including its hosted server tools.
    const customModelEnabled = pc.customModelEnabled === true
    const modelId = resolveProfileModelId(profile, customModelEnabled ? undefined : { defaultModelId })
    const matchingModel = profile.modelInfo?.id === modelId ? profile.modelInfo : undefined
    const registryModel = selectedDeclaration(profile.provider, modelId, models)
    const declaredModel = selectedDeclaration(profile.provider, modelId, models, matchingModel)
    const inheritedModel = resolveOpenAIProviderModel(modelId, declaredModel, models)
    const baseModel = resolveSearchModel(inheritedModel, matchingModel)
    const searchUndeclared = resolveOpenAIProviderModel(modelId, registryModel, models).capabilities?.tools === undefined
    const modelInfo = buildEffectiveModelInfo(modelId, baseModel, {
        capabilities: pc.capabilities,
        pricing: pc.pricing,
        enableLongContext: pc.enableLongContext,
        pricingTiersEnabled: pc.pricingTiersEnabled,
    })
    const compatibilityCapabilities = customModelEnabled
        ? mergeCapabilities(declaredModel?.capabilities, pc.capabilities ?? {})
        : modelInfo.capabilities
    const compatibilityNotice = getModelCompatibilityNotice(
        {
            capabilities: compatibilityCapabilities,
            requireCompleteMetadata: customModelEnabled,
        },
        t,
    )
    // A free-form ID without a protocol follows the handler's Chat default, not a different catalog entry.
    const apiFormats = declaredModel?.apiFormats?.length ? declaredModel.apiFormats : CUSTOM_OPENAI_API_FORMATS
    const selectedApiFormat = resolveApiFormat(
        pc.apiFormat ?? openAiEndpointToApiFormat(pc.apiEndpoint),
        { apiFormats },
        ApiFormat.OPENAI_CHAT,
    )
    const hostedWebSearchAvailable =
        modelInfo.capabilities?.tools?.includes(ServerTool.WEB_SEARCH) === true &&
        isServerToolEnabled(ServerTool.WEB_SEARCH, pc.disabledServerTools) &&
        selectedApiFormat === ApiFormat.OPENAI_RESPONSES
    const websocketEnabled = selectedApiFormat === ApiFormat.OPENAI_RESPONSES && pc.websocketEnabled === true
    const thinking = modelInfo.capabilities?.thinking
    const thinkingSupported = thinking?.supported === true && modelInfo.capabilities?.supportsReasoning !== false
    const effortSupported = thinkingSupported && thinking?.mode === "effort"
    const budgetSupported = thinkingSupported && thinking?.mode === "budget"
    // Only describe the helper's undeclared compatibility fallback as tentative.
    // Inherited catalog levels and explicit model/profile declarations keep their normal help.
    const compatibilityThinking =
        (declaredModel ?? openAiModelInfoSaneDefaults).capabilities?.thinking === undefined &&
        pc.capabilities?.thinking === undefined &&
        thinking?.mode === "effort" &&
        thinking.defaultEffort === undefined &&
        thinking.defaultEnabled === true &&
        thinking.canDisable === true
    const handleCapabilitiesUpdate = (updates: Partial<ModelCapabilities>) => {
        const base = configToUpdate()
        onUpdate({ openai: { ...base, capabilities: editCapabilities(base.capabilities, updates) } })
    }

    const handlePricingUpdate = (updates: Partial<ModelPricing>) => {
        const base = configToUpdate()
        onUpdate({
            openai: {
                ...base,
                pricing: mergePricing(base.pricing, updates),
                ...(hasBands(updates) ? { pricingTiersEnabled: true } : {}),
            },
        })
    }

    // Record the hosted tools this profile turns off. The model's own declaration
    // stays in the registry so the switch can never erase a real capability.
    const handleDisabledServerToolsUpdate = (disabledServerTools: ServerTool[]) => {
        onUpdate({ openai: { ...configToUpdate(), disabledServerTools } })
    }

    const updateWebSearch = (enabled: boolean) => {
        const current = configToUpdate()
        onUpdate({
            ...(enabled ? { modelInfo: withSearchChoice(modelId, matchingModel) } : {}),
            openai: {
                ...current,
                disabledServerTools: withServerToolSwitch(current.disabledServerTools, ServerTool.WEB_SEARCH, enabled),
            },
        })
    }

    /**
     * Commits a model id from the merged picker.
     *
     * A listed model keeps its catalog-driven formats; an id that only the
     * provider's listing returned falls back to the formats a custom
     * OpenAI-compatible endpoint supports.
     */
    const handleModelChange = (nextModelId: string) => {
        const nextModel = selectedDeclaration(profile.provider, nextModelId, models)
        const nextFormats = nextModel?.apiFormats?.length ? nextModel.apiFormats : CUSTOM_OPENAI_API_FORMATS
        const nextApiFormat = resolveApiFormat(selectedApiFormat, { apiFormats: nextFormats }, ApiFormat.OPENAI_CHAT)
        const current = configToUpdate()
        onUpdate({
            modelId: nextModelId,
            modelInfo: undefined,
            openai: {
                ...current,
                apiEndpoint: undefined,
                apiFormat: nextApiFormat,
                ...(nextApiFormat === ApiFormat.OPENAI_RESPONSES ? {} : { websocketEnabled: false }),
            },
        })
    }

    /**
     * Turning the switch on replaces the picker with a free-form id field.
     * The id is kept so toggling back and forth does not discard the selection.
     */
    const handleToggleCustomModel = (enabled: boolean) => {
        onUpdate({ openai: { ...configToUpdate(), customModelEnabled: enabled } })
    }

    return (
        <ProviderForm>
            <ProfileSection>
                <BaseUrlField
                    enabled={customUrlEnabled}
                    initialValue={profile.baseUrl}
                    onChange={(value) => onUpdate({ baseUrl: value || undefined })}
                    onEnabledChange={(enabled) => setCustomUrlToggle({ profileId: profile.id, enabled })}
                    placeholder={t("settings.ui.enterBaseUrl")}
                />

                <ApiKeyField
                    initialValue={profile.apiKey}
                    onChange={(value) => onUpdate({ apiKey: value })}
                    providerName="OpenAI"
                    signupUrl="https://platform.openai.com/api-keys"
                />
            </ProfileSection>

            {showModelOptions && (
                <>
                    <ProfileSection>
                        <VSCodeCheckbox
                            checked={customModelEnabled}
                            onChange={(event: Event | React.FormEvent<HTMLElement>) =>
                                handleToggleCustomModel((event.target as HTMLInputElement | null)?.checked === true)
                            }>
                            {t("settings.ui.customModelId")}
                        </VSCodeCheckbox>

                        {customModelEnabled ? (
                            <ProfileField htmlFor={customModelFieldId} label={t("settings.ui.modelId")}>
                                <DebouncedTextField
                                    ariaLabel={t("settings.ui.modelId")}
                                    className="w-full"
                                    id={customModelFieldId}
                                    initialValue={profile.modelId ?? ""}
                                    onChange={(value) => onUpdate({ modelId: value, modelInfo: undefined })}
                                    placeholder={t("settings.ui.enterModelId")}
                                />
                            </ProfileField>
                        ) : (
                            <ModelAutocomplete
                                label={t("settings.ui.model")}
                                models={modelOptions}
                                onChange={handleModelChange}
                                optionOrigins={optionOrigins}
                                placeholder={t("settings.ui.searchModel")}
                                refresh={modelRefresh}
                                selectedModelId={modelId}
                            />
                        )}

                        <ApiFormatSelector
                            apiFormats={apiFormats}
                            fallbackApiFormat={ApiFormat.OPENAI_CHAT}
                            onChange={(apiFormat) =>
                                onUpdate({
                                    openai: {
                                        ...configToUpdate(),
                                        apiEndpoint: undefined,
                                        apiFormat,
                                        ...(apiFormat === ApiFormat.OPENAI_RESPONSES ? {} : { websocketEnabled: false }),
                                    },
                                })
                            }
                            selectedApiFormat={selectedApiFormat}
                        />

                        {selectedApiFormat === ApiFormat.OPENAI_RESPONSES ? (
                            <VSCodeCheckbox
                                checked={websocketEnabled}
                                onChange={(event: Event | React.FormEvent<HTMLElement>) =>
                                    onUpdate({
                                        openai: {
                                            ...configToUpdate(),
                                            apiEndpoint: undefined,
                                            apiFormat: ApiFormat.OPENAI_RESPONSES,
                                            websocketEnabled: (event.target as HTMLInputElement | null)?.checked === true,
                                        },
                                    })
                                }>
                                {t("settings.ui.useWebsocket")}
                            </VSCodeCheckbox>
                        ) : null}

                        {(effortSupported || budgetSupported) && (
                            <ThinkingControl
                                defaultEffort={thinking?.defaultEffort}
                                defaultEnabled={thinking?.defaultEnabled}
                                disableSupported={thinking?.canDisable !== false}
                                effortDescription={
                                    compatibilityThinking ? t("settings.ui.openai.compatibilityThinkingHelp") : undefined
                                }
                                effortOptions={thinking?.effortLevels}
                                maxBudget={thinking?.maxBudget}
                                minBudget={thinking?.minBudget}
                                mode={effortSupported ? "effort-only" : "budget-only"}
                                onReasoningConfigUpdate={(reasoning) => onUpdate({ openai: { ...configToUpdate(), reasoning } })}
                                persistentDescription={t("settings.ui.persistentHelp")}
                                persistentSupported={thinking?.persistentSupported === true}
                                reasoningConfig={pc.reasoning}
                                showModeSelector={false}
                            />
                        )}

                        <OpenAIServiceTierSelector
                            onServiceTierChange={(serviceTier) => onUpdate({ openai: { ...configToUpdate(), serviceTier } })}
                            onServiceTierEnabledChange={(serviceTierEnabled) =>
                                onUpdate({ openai: { ...configToUpdate(), serviceTierEnabled } })
                            }
                            serviceTier={pc.serviceTier}
                            serviceTierEnabled={pc.serviceTierEnabled}
                        />
                    </ProfileSection>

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
                                {imageProfiles === undefined ? null : (
                                    <ImageSourceSettings
                                        apiFormat={selectedApiFormat}
                                        imageProfiles={imageProfiles}
                                        onUpdate={onUpdate}
                                        profile={profile}
                                    />
                                )}
                            </>
                        }
                        defaults={baseModel}
                        disabledServerTools={pc.disabledServerTools}
                        fields={{
                            // OpenAI models are controlled directly by context size; they have no
                            // context-window tiers. Pricing tiers are usage-based tiered pricing.
                            capabilities: [
                                "maxTokens",
                                "contextWindow",
                                "supportsImages",
                                "hostedWebSearch",
                                ...(customModelEnabled ? (["supportsBrowserAction"] as const) : []),
                                "supportsPromptCache",
                                "supportsTools",
                                "temperature",
                            ],
                            pricing: customUrlEnabled
                                ? ["inputPrice", "outputPrice", "cacheWritesPrice", "cacheReadsPrice", "pricingTiers"]
                                : [],
                        }}
                        key={`${profile.id}:${modelId}`}
                        limits={modelInfo.capabilities}
                        onCapabilitiesUpdate={handleCapabilitiesUpdate}
                        onDisabledServerToolsUpdate={handleDisabledServerToolsUpdate}
                        onPricingReset={() =>
                            onUpdate({ openai: { ...configToUpdate(), pricing: undefined, pricingTiersEnabled: undefined } })
                        }
                        onPricingUpdate={handlePricingUpdate}
                        onWebSearchUpdate={searchUndeclared ? updateWebSearch : undefined}
                        pricing={pc.pricing}
                        pricingTiersEnabled={pc.pricingTiersEnabled === true}
                        tiersEditable={true}
                    />
                </>
            )}

            <CustomHeaders
                headers={pc.openAiHeaders}
                onChange={(openAiHeaders) => onUpdate({ openai: { ...configToUpdate(), openAiHeaders } })}
            />

            {compatibilityNotice ? (
                <ProfileNotice title={compatibilityNotice.title} variant={compatibilityNotice.variant}>
                    {compatibilityNotice.message}
                </ProfileNotice>
            ) : null}

            {showModelOptions && (
                <ModelInfoView apiFormat={selectedApiFormat} isPopup={isPopup} modelInfo={modelInfo} selectedModelId={modelId} />
            )}
        </ProviderForm>
    )
}

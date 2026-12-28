import { openAiModelInfoSaneDefaults } from "@shared/api"
import { ApiFormat } from "@shared/proto/dline/models/metadata"
import { AzureOpenAiProviderConfig } from "@shared/proto/dline/provider/azure_openai"
import { parseAzureOpenAiEndpoint } from "@shared/providers/azure-openai-endpoint"
import { editCapabilities, mergePricing } from "@shared/providers/effective-model-info"
import { hasBands } from "@shared/providers/pricing-shape"
import { type ReactNode, useId } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ApiFormatSelector } from "../common/ApiFormatSelector"
import { ApiKeyField } from "../common/ApiKeyField"
import { CustomHeaders } from "../common/CustomHeaders"
import { DebouncedTextField } from "../common/DebouncedTextField"
import { ModelConfiguration } from "../common/ModelConfiguration"
import { ProfileField, ProfileSection } from "../profile-ui"
import { ProviderForm } from "../profile-ui/ProviderForm"
import type { ApiProfile } from "./ProviderProfile"
import { usePendingProviderConfig } from "./usePendingProviderConfig"

const defaultConfig = AzureOpenAiProviderConfig.create({ streamIncludeUsage: true })
const formats = [ApiFormat.OPENAI_RESPONSES, ApiFormat.OPENAI_CHAT]
// An Azure deployment without a declaration inherits native tools from its endpoint.
const deploymentDefaults = {
    capabilities: {
        ...openAiModelInfoSaneDefaults.capabilities,
        supportsTools: undefined,
        contextWindow: undefined,
        maxTokens: undefined,
    },
}

interface AzureOpenAIProviderProps {
    profile: ApiProfile
    webTools?: ReactNode
    onUpdate: (updates: Partial<ApiProfile>) => void
}

export function AzureOpenAIProvider({ profile, onUpdate, webTools }: AzureOpenAIProviderProps) {
    const { t } = useUiTranslation()
    const id = useId()
    const { config, latest, publish } = usePendingProviderConfig(profile.id, profile.azureOpenai ?? defaultConfig)
    const format = config.legacyApiVersion ? ApiFormat.OPENAI_CHAT : ApiFormat.OPENAI_RESPONSES
    const model = profile.modelInfo?.id === profile.modelId ? profile.modelInfo : undefined
    const updateConfig = (updates: Partial<AzureOpenAiProviderConfig>) => {
        const next = { ...latest(), ...updates }
        publish(next)
        onUpdate({ azureOpenai: next })
    }
    const invalidEndpoint = Boolean(profile.baseUrl && !parseAzureOpenAiEndpoint(profile.baseUrl))

    return (
        <ProviderForm>
            <ProfileSection>
                <ProfileField
                    error={invalidEndpoint ? t("settings.ui.azure.endpointError") : undefined}
                    htmlFor={`${id}-endpoint`}
                    label={t("settings.ui.azure.endpoint")}>
                    <DebouncedTextField
                        ariaLabel={t("settings.ui.azure.endpoint")}
                        id={`${id}-endpoint`}
                        initialValue={profile.baseUrl ?? ""}
                        onChange={(baseUrl) => onUpdate({ baseUrl: baseUrl.trim() || undefined })}
                        placeholder="https://my-resource.openai.azure.com"
                    />
                </ProfileField>
                <label className="flex min-w-0 items-center gap-2">
                    <input
                        checked={config.useEntraId}
                        onChange={(event) => updateConfig({ useEntraId: event.target.checked })}
                        type="checkbox"
                    />
                    {t("settings.ui.azure.useEntraId")}
                </label>
                {!config.useEntraId && (
                    <ApiKeyField
                        initialValue={profile.apiKey}
                        onChange={(apiKey) => onUpdate({ apiKey })}
                        providerName="Azure OpenAI"
                    />
                )}
                <ProfileField
                    description={t("settings.ui.azure.legacyHelp")}
                    htmlFor={`${id}-version`}
                    label={t("settings.ui.azure.legacyVersion")}>
                    <DebouncedTextField
                        ariaLabel={t("settings.ui.azure.legacyVersion")}
                        id={`${id}-version`}
                        initialValue={config.legacyApiVersion ?? ""}
                        onChange={(value) => updateConfig({ legacyApiVersion: value.trim() || undefined })}
                    />
                </ProfileField>
            </ProfileSection>
            <ProfileSection>
                <ProfileField
                    description={t("settings.ui.azure.deploymentHelp")}
                    htmlFor={`${id}-deployment`}
                    label={t("settings.ui.azure.deployment")}>
                    <DebouncedTextField
                        ariaLabel={t("settings.ui.azure.deployment")}
                        id={`${id}-deployment`}
                        initialValue={profile.modelId}
                        onChange={(value) => onUpdate({ modelId: value.trim(), modelInfo: undefined })}
                    />
                </ProfileField>
                <ApiFormatSelector
                    apiFormats={formats}
                    fallbackApiFormat={format}
                    onChange={(apiFormat) => updateConfig({ apiFormat })}
                    selectedApiFormat={config.apiFormat ?? format}
                />
            </ProfileSection>
            <ModelConfiguration
                apiFormat={config.apiFormat ?? format}
                capabilities={config.capabilities}
                capabilityControls={webTools}
                defaults={model ?? deploymentDefaults}
                fields={{
                    capabilities: [
                        "maxTokens",
                        "contextWindow",
                        "supportsImages",
                        "supportsTools",
                        "supportsPromptCache",
                        "temperature",
                    ],
                    pricing: ["inputPrice", "outputPrice", "cacheWritesPrice", "cacheReadsPrice", "pricingTiers"],
                }}
                onCapabilitiesUpdate={(updates) =>
                    updateConfig({ capabilities: editCapabilities(latest().capabilities, updates) })
                }
                onPricingReset={() => updateConfig({ pricing: undefined, pricingTiersEnabled: undefined })}
                onPricingUpdate={(updates) =>
                    updateConfig({
                        pricing: mergePricing(latest().pricing, updates),
                        ...(hasBands(updates) ? { pricingTiersEnabled: true } : {}),
                    })
                }
                pricing={config.pricing}
                pricingTiersEnabled={config.pricingTiersEnabled === true}
                tiersEditable
            />
            <CustomHeaders headers={config.openAiHeaders} onChange={(openAiHeaders) => updateConfig({ openAiHeaders })} />
        </ProviderForm>
    )
}

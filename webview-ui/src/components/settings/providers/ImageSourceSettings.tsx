import { GPT_IMAGE_2_SUBSCRIPTION_MODEL_ID, isGptSubscriptionImageModelId } from "@shared/image-generation"
import { ProviderModelsRequest } from "@shared/proto/dline/models"
import { ApiFormat } from "@shared/proto/dline/models/metadata"
import { type ImageGenerationProfile, ImageGenerationSource as Source } from "@shared/proto/dline/profile"
import { resolvePrimaryCatalogKey } from "@shared/providers/provider-catalog-key"
import { useEffect, useId } from "react"
import { Switch } from "@/components/ui/switch"
import type { UiTranslator } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ModelsServiceClient } from "@/services/grpc-client"
import { ProfileField, ProfileSection } from "../profile-ui"
import type { ApiProfile } from "./ProviderProfile"
import { useModelRefresh } from "./useModelRefresh"
import { getCachedProviderDefaultImageModelId, useProviderModels } from "./useProviderModels"

interface Props {
    profile: ApiProfile
    /** Enabled independent image profiles. */
    imageProfiles: readonly ImageGenerationProfile[]
    apiFormat?: ApiFormat
    onUpdate: (updates: Partial<ApiProfile>) => void
}

interface SourceOption {
    value: Source
    label: string
}

const controlClass = "min-h-7 w-full rounded-xs border border-input-border bg-input-background px-2 text-sm"
const none = Source.IMAGE_GENERATION_SOURCE_UNSPECIFIED
const subscription = Source.IMAGE_GENERATION_SOURCE_GPT_SUBSCRIPTION
const gptApi = Source.IMAGE_GENERATION_SOURCE_GPT_API
const independent = Source.IMAGE_GENERATION_SOURCE_INDEPENDENT
const hosted = Source.IMAGE_GENERATION_SOURCE_HOSTED

/** Whether the Profile enables image generation through one of its configured sources. */
function hasImageSource(source: Source | undefined): boolean {
    return source !== undefined && source !== none && source !== Source.UNRECOGNIZED
}

function providerImageSourceOptions(
    profile: ApiProfile,
    imageProfiles: readonly ImageGenerationProfile[],
    apiFormat: ApiFormat | undefined,
    t: UiTranslator,
): SourceOption[] {
    const openai = profile.provider === "openai"
    const codex = profile.provider === "openai-codex"
    const azure = profile.provider === "azure-openai"
    const enabledProfiles = imageProfiles.filter((candidate) => candidate.enabled)
    const responses = codex || (openai && apiFormat === ApiFormat.OPENAI_RESPONSES)
    return [
        ...(responses || (azure && profile.imageSource === subscription)
            ? [{ value: subscription, label: t("settings.ui.gptSubscription") }]
            : []),
        ...(openai || (azure && profile.imageSource === gptApi) ? [{ value: gptApi, label: "GPT API" }] : []),
        ...(enabledProfiles.length > 0 || profile.imageSource === independent
            ? [{ value: independent, label: t("settings.ui.independent") }]
            : []),
        ...(responses || (azure && profile.imageSource === hosted) ? [{ value: hosted, label: t("settings.ui.hosted") }] : []),
    ]
}

function sourceUpdate(
    source: Source,
    profile: ApiProfile,
    imageProfiles: readonly ImageGenerationProfile[],
): Partial<ApiProfile> {
    const enabledProfiles = imageProfiles.filter((candidate) => candidate.enabled)
    const selected = source === independent ? enabledProfiles[0] : undefined
    const provider =
        source === independent ? selected?.provider : profile.provider === "azure-openai" ? "openai" : profile.provider
    const modelId =
        source === gptApi || source === independent
            ? getCachedProviderDefaultImageModelId(provider ? resolvePrimaryCatalogKey(provider) : "")
            : undefined
    return { imageSource: source, imageProfileId: selected?.id, imageModelId: modelId || undefined }
}

export function ImageSourceSettings({ imageProfiles, profile, apiFormat, onUpdate }: Props) {
    const { t } = useUiTranslation()
    const id = useId()
    const enabled = hasImageSource(profile.imageSource)
    const options = providerImageSourceOptions(profile, imageProfiles, apiFormat, t)
    const toggle = (next: boolean) => {
        if (!next) {
            onUpdate({ imageSource: none, imageProfileId: undefined, imageModelId: undefined })
            return
        }
        const first = options[0]
        if (first) onUpdate(sourceUpdate(first.value, profile, imageProfiles))
    }

    return (
        <ProfileSection>
            <ProfileField
                actions={
                    <Switch checked={enabled} disabled={!enabled && options.length === 0} id={id} onCheckedChange={toggle} />
                }
                description={
                    !enabled && options.length === 0 ? t("settings.ui.imageIndependentHelp") : t("settings.ui.imageScope")
                }
                htmlFor={id}
                label={t("settings.ui.features.images")}
            />
            {enabled && (
                <ImageBinding
                    apiFormat={apiFormat}
                    imageProfiles={imageProfiles}
                    onUpdate={onUpdate}
                    options={options}
                    profile={profile}
                />
            )}
        </ProfileSection>
    )
}

// Do not mount discovery hooks for a stored subscription while image generation is disabled for this Profile.
function ImageBinding({ profile, imageProfiles, apiFormat, onUpdate, options }: Props & { options: SourceOption[] }) {
    const { t } = useUiTranslation()
    const id = useId()
    const openai = profile.provider === "openai"
    const codex = profile.provider === "openai-codex"
    const azure = profile.provider === "azure-openai"
    const enabledProfiles = imageProfiles.filter((candidate) => candidate.enabled)
    const boundProfile = enabledProfiles.find((candidate) => candidate.id === profile.imageProfileId)
    const responses = codex || (openai && apiFormat === ApiFormat.OPENAI_RESPONSES)
    const source = options.find(({ value }) => value === profile.imageSource)?.value ?? none
    const imageProvider = source === independent ? boundProfile?.provider : azure ? "openai" : profile.provider
    const catalog = useProviderModels(imageProvider ? resolvePrimaryCatalogKey(imageProvider) : "")
    const { modelRefresh, value: remoteIds } = useModelRefresh({
        key: JSON.stringify([profile.id, profile.provider, profile.baseUrl, profile.apiKey]),
        enabled: (openai || codex) && responses,
        load: async (forceRefresh) => {
            const response = await ModelsServiceClient.refreshProviderModels(
                ProviderModelsRequest.create({
                    providerId: profile.provider,
                    profileId: profile.id,
                    baseUrl: profile.baseUrl,
                    apiKey: profile.apiKey,
                    forceRefresh,
                    imageModelsOnly: true,
                }),
            )
            return response.values
        },
    })

    const loadImageModels = modelRefresh.onOpen
    useEffect(() => {
        if (source === subscription) loadImageModels()
    }, [source, loadImageModels])

    const usesSubscriptionListing = source === subscription && (openai || codex)
    const bundledIds = Object.keys(catalog.imageModels).filter((id) =>
        usesSubscriptionListing ? isGptSubscriptionImageModelId(id) : id !== GPT_IMAGE_2_SUBSCRIPTION_MODEL_ID,
    )
    const listedIds = usesSubscriptionListing ? (remoteIds ?? []) : []
    const modelIds = new Set(listedIds.length ? listedIds : bundledIds)
    const savedModel = profile.imageModelId
    if (usesSubscriptionListing && savedModel && isGptSubscriptionImageModelId(savedModel)) {
        modelIds.add(savedModel)
    }
    const selectedModel = savedModel && modelIds.has(savedModel) ? savedModel : ""
    const implicitModel = listedIds.length
        ? undefined
        : modelIds.has(catalog.defaultImageModelId)
          ? catalog.defaultImageModelId
          : undefined
    const showModel =
        (source === subscription || source === gptApi || (source === independent && boundProfile)) && modelIds.size > 0
    return (
        <ProfileSection aria-label={t("settings.ui.imageSource")}>
            <ProfileField htmlFor={`${id}-source`} label={t("settings.ui.imageSource")}>
                <select
                    className={controlClass}
                    id={`${id}-source`}
                    onChange={(event) => onUpdate(sourceUpdate(Number(event.target.value) as Source, profile, imageProfiles))}
                    value={source}>
                    {options.map(({ value, label }) => (
                        <option key={value} value={value}>
                            {label}
                        </option>
                    ))}
                </select>
            </ProfileField>
            {source === independent ? (
                <ProfileField htmlFor={`${id}-profile`} label={t("settings.ui.imageProfile")}>
                    <select
                        className={controlClass}
                        id={`${id}-profile`}
                        onChange={(event) => {
                            const selected = enabledProfiles.find((candidate) => candidate.id === event.target.value)
                            onUpdate({
                                imageProfileId: selected?.id,
                                imageModelId: selected
                                    ? getCachedProviderDefaultImageModelId(resolvePrimaryCatalogKey(selected.provider)) ||
                                      undefined
                                    : undefined,
                            })
                        }}
                        value={boundProfile?.id ?? ""}>
                        <option value="">{t("settings.ui.selectImageProfile")}</option>
                        {enabledProfiles.map((candidate) => (
                            <option key={candidate.id} value={candidate.id}>
                                {candidate.name}
                            </option>
                        ))}
                    </select>
                </ProfileField>
            ) : null}
            {source === hosted ? (
                <p className="m-0 text-xs text-description">
                    {codex ? t("settings.ui.hostedCodexHelp") : t("settings.ui.hostedApiHelp")}
                </p>
            ) : null}
            {showModel ? (
                <ProfileField htmlFor={`${id}-model`} label={t("settings.ui.imageModel")}>
                    <select
                        className={controlClass}
                        id={`${id}-model`}
                        onChange={(event) => onUpdate({ imageModelId: event.target.value })}
                        onFocus={source === subscription ? modelRefresh.onOpen : undefined}
                        value={selectedModel || implicitModel || ""}>
                        <option disabled value="">
                            {t("settings.ui.selectModel")}
                        </option>
                        {[...modelIds].map((modelId) => (
                            <option key={modelId} value={modelId}>
                                {catalog.imageModels[modelId]?.name || modelId}
                            </option>
                        ))}
                    </select>
                </ProfileField>
            ) : null}
        </ProfileSection>
    )
}

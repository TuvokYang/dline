import { GPT_IMAGE_2_SUBSCRIPTION_MODEL_ID, isGptSubscriptionImageModelId } from "@shared/image-generation"
import { ApiFormat } from "@shared/proto/dline/models/metadata"
import { type ImageGenerationProfile, ImageGenerationSource as Source } from "@shared/proto/dline/profile"
import { useId } from "react"
import { Switch } from "@/components/ui/switch"
import type { UiTranslator } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ProfileField, ProfileSection } from "../profile-ui"
import type { ApiProfile } from "./ProviderProfile"
import { useProviderModels } from "./useProviderModels"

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

function sourceUpdate(source: Source, imageProfiles: readonly ImageGenerationProfile[]): Partial<ApiProfile> {
    const selected = source === independent ? imageProfiles.find((candidate) => candidate.enabled) : undefined
    return { imageSource: source, imageProfileId: selected?.id, imageModelId: undefined }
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
        if (first) onUpdate(sourceUpdate(first.value, imageProfiles))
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

function ImageBinding({ profile, imageProfiles, onUpdate, options }: Props & { options: SourceOption[] }) {
    const { t } = useUiTranslation()
    const id = useId()
    const openai = profile.provider === "openai"
    const codex = profile.provider === "openai-codex"
    const enabledProfiles = imageProfiles.filter((candidate) => candidate.enabled)
    const boundProfile = enabledProfiles.find((candidate) => candidate.id === profile.imageProfileId)
    const source = options.find(({ value }) => value === profile.imageSource)?.value ?? none
    const catalog = useProviderModels(profile)
    const usesSubscriptionListing = source === subscription && (openai || codex)
    const modelIds = new Set(
        catalog.imageModels
            .map(({ id }) => id)
            .filter((id) =>
                usesSubscriptionListing ? isGptSubscriptionImageModelId(id) : id !== GPT_IMAGE_2_SUBSCRIPTION_MODEL_ID,
            ),
    )
    const savedModel = profile.imageModelId
    if (usesSubscriptionListing && savedModel && isGptSubscriptionImageModelId(savedModel)) {
        modelIds.add(savedModel)
    }
    const selectedModel = savedModel && modelIds.has(savedModel) ? savedModel : ""
    const implicitModel = modelIds.has(catalog.defaultImageModelId) ? catalog.defaultImageModelId : undefined
    const showModel =
        (source === subscription || source === gptApi || (source === independent && boundProfile)) && modelIds.size > 0
    return (
        <ProfileSection aria-label={t("settings.ui.imageSource")}>
            <ProfileField htmlFor={`${id}-source`} label={t("settings.ui.imageSource")}>
                <select
                    className={controlClass}
                    id={`${id}-source`}
                    onChange={(event) => onUpdate(sourceUpdate(Number(event.target.value) as Source, imageProfiles))}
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
                                imageModelId: undefined,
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
                        value={selectedModel || implicitModel || ""}>
                        <option disabled value="">
                            {t("settings.ui.selectModel")}
                        </option>
                        {[...modelIds].map((modelId) => (
                            <option key={modelId} value={modelId}>
                                {catalog.imageModels.find(({ id }) => id === modelId)?.name || modelId}
                            </option>
                        ))}
                    </select>
                </ProfileField>
            ) : null}
        </ProfileSection>
    )
}

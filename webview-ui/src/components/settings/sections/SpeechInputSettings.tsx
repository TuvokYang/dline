import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"

export interface SpeechProfileOption {
    readonly profileId: string
    readonly name: string
    readonly provider: string
}

export interface SpeechInputSettingsProps {
    /** Whether voice input is enabled (`speechInputEnabled`). */
    readonly enabled: boolean
    /** Selected Profile id; `undefined` means the first available Profile. */
    readonly profileId?: string
    /** Profiles that are enabled, marked `speech`, and backed by a speech provider. */
    readonly profiles: readonly SpeechProfileOption[]
    readonly onEnabledChange: (enabled: boolean) => void
    readonly onProfileChange: (profileId: string | undefined) => void
    readonly onOpenApiConfiguration?: () => void
}

const AUTO = "__auto__"

/**
 * Settings → Features → Voice input design: one enable switch, the provider
 * selector restricted to speech-capable Profiles, and a short note that the
 * Profile keeps its own API key and base URL.
 */
export function SpeechInputSettings({
    enabled,
    profileId,
    profiles,
    onEnabledChange,
    onProfileChange,
    onOpenApiConfiguration,
}: SpeechInputSettingsProps) {
    const { t } = useUiTranslation()
    const noProfiles = profiles.length === 0

    return (
        <div className="flex flex-col gap-3 py-3" data-testid="speech-input-settings">
            <div className="flex items-center justify-between gap-4">
                <div className="text-sm font-medium text-foreground">{t("settings.ui.features.speech")}</div>
                <Switch
                    aria-label={t("settings.ui.features.speech")}
                    checked={enabled}
                    disabled={noProfiles && !enabled}
                    onCheckedChange={onEnabledChange}
                    size="lg"
                />
            </div>
            <p className="m-0 text-xs text-description">{t("settings.ui.features.speechHelp")}</p>
            {enabled ? (
                <div className="flex flex-col gap-2">
                    <div className="flex flex-col gap-1">
                        <span className="text-xs font-medium text-foreground">{t("settings.ui.speech.provider")}</span>
                        <Select
                            disabled={noProfiles}
                            onValueChange={(value) => onProfileChange(value === AUTO ? undefined : value)}
                            value={profileId ?? AUTO}>
                            <SelectTrigger aria-label={t("settings.ui.speech.provider")} className="w-full">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {noProfiles ? null : <SelectItem value={AUTO}>{t("settings.ui.speech.auto")}</SelectItem>}
                                {profiles.map((profile) => (
                                    <SelectItem key={profile.profileId} value={profile.profileId}>
                                        {profile.name}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>
                    <p className="m-0 text-xs text-description">
                        {noProfiles ? t("settings.ui.speech.noProfiles") : t("settings.ui.speech.providerHelp")}
                    </p>
                    {onOpenApiConfiguration && noProfiles ? (
                        <button
                            className="self-start rounded-xs border border-editor-widget-border/60 bg-transparent px-2 py-1 text-xs text-foreground hover:bg-toolbar-hover"
                            onClick={onOpenApiConfiguration}
                            type="button">
                            {t("settings.ui.speech.configure")}
                        </button>
                    ) : null}
                </div>
            ) : null}
        </div>
    )
}

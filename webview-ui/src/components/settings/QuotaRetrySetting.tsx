import { useState } from "react"
import { Switch } from "@/components/ui/switch"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ProfileField } from "./profile-ui"
import { updateSetting } from "./utils/settingsHandlers"

export default function QuotaRetrySetting() {
    const { autoRetryUsageLimit } = useExtensionState()
    const { t } = useUiTranslation()
    const [status, setStatus] = useState<"idle" | "saving" | "failed">("idle")

    const change = async (enabled: boolean) => {
        setStatus("saving")
        try {
            await updateSetting("autoRetryUsageLimit", enabled)
            setStatus("idle")
        } catch {
            setStatus("failed")
        }
    }

    return (
        <ProfileField
            aria-busy={status === "saving"}
            description={t("settings.general.quotaRetry.description")}
            error={status === "failed" ? t("settings.general.quotaRetry.saveError") : undefined}
            htmlFor="quota-retry-setting"
            label={t("settings.general.quotaRetry.label")}>
            <Switch
                checked={autoRetryUsageLimit ?? true}
                disabled={status === "saving"}
                id="quota-retry-setting"
                onCheckedChange={(enabled) => void change(enabled)}
            />
        </ProfileField>
    )
}

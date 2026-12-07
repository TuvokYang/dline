import React from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { DebouncedTextField } from "./common/DebouncedTextField"
import { ProfileField } from "./profile-ui"
import { updateSetting } from "./utils/settingsHandlers"

/** Mirrors the declared default so an older state payload still shows a usable value. */
const DEFAULT_STREAM_IDLE_TIMEOUT_SECONDS = 120

const StreamIdleTimeoutSetting: React.FC = () => {
    const { streamIdleTimeoutSeconds } = useExtensionState()
    const { t } = useUiTranslation()

    const handleChange = (raw: string) => {
        const seconds = Number.parseInt(raw, 10)
        // The controller rejects anything that is not a positive whole number, so an
        // in-progress edit must not be written as an invalid setting.
        if (!Number.isSafeInteger(seconds) || seconds <= 0) return
        updateSetting("streamIdleTimeoutSeconds", seconds)
    }

    return (
        <ProfileField
            description={t("settings.general.streamIdleTimeout.description")}
            htmlFor="stream-idle-timeout-input"
            label={t("settings.general.streamIdleTimeout.label")}>
            <DebouncedTextField
                ariaLabel={t("settings.general.streamIdleTimeout.label")}
                className="min-h-7 w-full"
                id="stream-idle-timeout-input"
                initialValue={String(streamIdleTimeoutSeconds ?? DEFAULT_STREAM_IDLE_TIMEOUT_SECONDS)}
                onChange={handleChange}
                placeholder={String(DEFAULT_STREAM_IDLE_TIMEOUT_SECONDS)}
            />
        </ProfileField>
    )
}

export default React.memo(StreamIdleTimeoutSetting)

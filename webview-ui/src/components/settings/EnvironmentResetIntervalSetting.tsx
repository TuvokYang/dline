import {
    DISABLED_ENVIRONMENT_RESET_INTERVAL,
    MAX_ENVIRONMENT_RESET_INTERVAL,
    normalizeEnvironmentResetInterval,
} from "@shared/environment-reset"
import { useEffect, useRef, useState } from "react"
import { Input } from "@/components/ui/input"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ProfileField } from "./profile-ui"
import { updateSetting } from "./utils/settingsHandlers"

const FIELD_ID = "environment-reset-interval"

/** A whole number of turns inside the supported range; anything else is an incomplete draft. */
function parseInterval(value: string): number | undefined {
    if (!/^\d+$/.test(value.trim())) return undefined
    const interval = Number(value)
    return interval <= MAX_ENVIRONMENT_RESET_INTERVAL ? interval : undefined
}

/**
 * Turns between periodic full environment rebuilds.
 *
 * The field commits on blur rather than per keystroke: every prefix of a
 * multi-digit entry is itself a valid turn count ("1" on the way to "12"), so
 * saving while typing would persist cadences the user never chose.
 */
const EnvironmentResetIntervalSetting = () => {
    const { t } = useUiTranslation()
    const { environmentResetInterval } = useExtensionState()
    const persisted = normalizeEnvironmentResetInterval(environmentResetInterval)
    const [draft, setDraft] = useState<string>()
    const [submitted, setSubmitted] = useState<number>()
    const [status, setStatus] = useState<"idle" | "saving" | "failed">("idle")
    const generation = useRef(0)
    const displayed = draft ?? String(submitted ?? persisted)
    const invalid = parseInterval(displayed) === undefined

    useEffect(() => {
        if (status === "idle" && submitted === persisted) setSubmitted(undefined)
    }, [persisted, status, submitted])

    const commit = async () => {
        if (draft === undefined) return
        const interval = parseInterval(draft)
        setDraft(undefined)
        if (interval === undefined || interval === (submitted ?? persisted)) return
        const request = ++generation.current
        setSubmitted(interval)
        setStatus("saving")
        try {
            await updateSetting("environmentResetInterval", interval)
            if (request === generation.current) setStatus("idle")
        } catch {
            if (request !== generation.current) return
            setStatus("failed")
            setSubmitted(undefined)
        }
    }

    return (
        <ProfileField
            aria-busy={status === "saving"}
            description={t("settings.ui.context.reset.description", { max: MAX_ENVIRONMENT_RESET_INTERVAL })}
            error={
                invalid
                    ? t("settings.ui.context.reset.invalid", { max: MAX_ENVIRONMENT_RESET_INTERVAL })
                    : status === "failed"
                      ? t("settings.ui.context.reset.saveError")
                      : undefined
            }
            htmlFor={FIELD_ID}
            label={t("settings.ui.context.reset.label")}>
            <Input
                aria-invalid={invalid}
                className="h-8"
                id={FIELD_ID}
                max={MAX_ENVIRONMENT_RESET_INTERVAL}
                min={DISABLED_ENVIRONMENT_RESET_INTERVAL}
                onBlur={() => void commit()}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                    if (event.key !== "Enter") return
                    event.preventDefault()
                    void commit()
                }}
                step={1}
                type="number"
                value={displayed}
            />
        </ProfileField>
    )
}

export default EnvironmentResetIntervalSetting

import { FOCUS_LIMITS, type FocusChainSettings, type FocusInterval, focusSettings } from "@shared/FocusChainSettings"
import { useEffect, useRef, useState } from "react"
import { Input } from "@/components/ui/input"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ProfileField } from "./profile-ui"
import SettingsSlider from "./SettingsSlider"
import { updateSetting } from "./utils/settingsHandlers"

/** Each field keeps its own draft while same-key writes queue and older host snapshots arrive. */
function IntervalField({ field, value }: { field: FocusInterval; value: number }) {
    const { t } = useUiTranslation()
    const [draft, setDraft] = useState<string>()
    const [pending, setPending] = useState<number>()
    const [status, setStatus] = useState<"idle" | "saving" | "failed">("idle")
    const revision = useRef(0)
    const max = FOCUS_LIMITS[field]
    const current = pending ?? value
    const text = draft ?? String(current)
    const invalid = !/^\d+$/.test(text) || Number(text) < 1 || Number(text) > max
    const error = invalid
        ? t("settings.ui.context.focusInvalid", { max })
        : status === "failed"
          ? t("settings.ui.context.saveError")
          : undefined
    useEffect(() => {
        if (status === "idle" && pending === value) setPending(undefined)
    }, [pending, status, value])

    const save = async (next: number) => {
        if (invalid || next === current) return
        const request = ++revision.current
        setPending(next)
        setStatus("saving")
        try {
            await updateSetting("focusChainPatch", { [field]: next })
            if (revision.current === request) setStatus("idle")
        } catch {
            if (revision.current !== request) return
            setPending(undefined)
            setStatus("failed")
            if (field !== "remindClineInterval") setDraft((editing) => editing ?? String(next))
        }
    }
    if (field === "remindClineInterval") {
        return (
            <div>
                <SettingsSlider
                    label={t("settings.ui.context.reminder")}
                    max={max}
                    min={1}
                    onChange={(next) => void save(next)}
                    step={1}
                    value={current}
                    valueWidth="w-6"
                />
                {error && <span role="alert">{error}</span>}
            </div>
        )
    }
    const id = `focus-${field}`
    return (
        <ProfileField
            aria-busy={status === "saving"}
            description={field === "slowItemMinutes" ? t("settings.ui.context.slowHelp") : undefined}
            error={error}
            htmlFor={id}
            label={t(`settings.ui.context.${field}`)}>
            <Input
                aria-invalid={invalid}
                className="h-8"
                id={id}
                max={max}
                min={1}
                onBlur={() => {
                    if (draft === undefined || invalid) return
                    setDraft(undefined)
                    void save(Number(draft))
                }}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                    if (event.key !== "Enter") return
                    event.preventDefault()
                    event.currentTarget.blur()
                }}
                step={1}
                type="number"
                value={text}
            />
        </ProfileField>
    )
}

export function FocusIntervals({ settings }: { settings: FocusChainSettings }) {
    const values = focusSettings(settings)
    return (Object.keys(FOCUS_LIMITS) as FocusInterval[]).map((field) => (
        <IntervalField field={field} key={field} value={values[field]} />
    ))
}

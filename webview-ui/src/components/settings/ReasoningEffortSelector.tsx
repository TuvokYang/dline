import { memo, useId } from "react"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ProfileField } from "./profile-ui"
import { formatReasoningEffort } from "./utils/uiLabels"

interface ReasoningEffortSelectorProps {
    label?: string
    description?: string
    allowedEfforts: readonly string[]
    defaultEffort?: string
    reasoningEffort?: string
    onReasoningEffortChange: (value: string) => void
}

/** Display only caller-declared levels; an omitted default leaves the provider field unset. */
const ReasoningEffortSelector = ({
    label: customLabel,
    description: customDescription,
    allowedEfforts,
    defaultEffort,
    reasoningEffort,
    onReasoningEffortChange,
}: ReasoningEffortSelectorProps) => {
    const { t } = useUiTranslation()
    const id = useId()
    const label = customLabel ?? t("settings.ui.reasoningEffort")
    const description = customDescription ?? t("settings.ui.effortHelp")
    const efforts = allowedEfforts.filter((value) => value.length > 0)
    const selectedEffort =
        reasoningEffort && efforts.includes(reasoningEffort)
            ? reasoningEffort
            : defaultEffort && efforts.includes(defaultEffort)
              ? defaultEffort
              : ""
    const handleEffortChange = (value: string) => {
        if (efforts.includes(value)) onReasoningEffortChange(value)
    }
    if (efforts.length === 0) return null

    return (
        <ProfileField description={description} htmlFor={id} label={label}>
            <Select onValueChange={handleEffortChange} value={selectedEffort}>
                <SelectTrigger aria-label={label} className="w-full" id={id}>
                    <SelectValue placeholder={t("settings.ui.providerDefault")} />
                </SelectTrigger>
                <SelectContent>
                    {efforts.map((effort) => (
                        <SelectItem key={effort} value={effort}>
                            {formatReasoningEffort(t, effort)}
                        </SelectItem>
                    ))}
                </SelectContent>
            </Select>
        </ProfileField>
    )
}

export default memo(ReasoningEffortSelector)

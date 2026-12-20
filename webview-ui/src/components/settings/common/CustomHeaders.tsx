import { VSCodeButton } from "@vscode/webview-ui-toolkit/react"
import { useId } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ProfileActionRow, ProfileDisclosure, ProfileField } from "../profile-ui"
import { DebouncedTextField } from "./DebouncedTextField"

interface CustomHeadersProps {
    headers: Record<string, string>
    onChange: (headers: Record<string, string>) => void
}

export function CustomHeaders({ headers, onChange }: CustomHeadersProps) {
    const { t } = useUiTranslation()
    const id = useId()

    const addHeader = () => {
        let index = Object.keys(headers).length + 1
        while (Object.hasOwn(headers, `header${index}`)) index++
        onChange({ ...headers, [`header${index}`]: "" })
    }
    const updateHeader = (oldKey: string, key: string, value: string) => {
        const { [oldKey]: _, ...remaining } = headers
        onChange(key ? { ...remaining, [key]: value } : remaining)
    }

    return (
        <ProfileDisclosure title={t("settings.ui.openai.headers")}>
            <ProfileActionRow className="justify-end">
                <VSCodeButton onClick={addHeader}>{t("settings.ui.openai.addHeader")}</VSCodeButton>
            </ProfileActionRow>
            {Object.entries(headers).map(([key, value], index) => {
                const nameId = `${id}-header-${index}-name`
                const valueId = `${id}-header-${index}-value`
                return (
                    <div
                        className="grid min-w-0 grid-cols-1 gap-2 xs:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
                        data-testid="custom-header-row"
                        key={`${key}-${index}`}>
                        <ProfileField htmlFor={nameId} label={t("settings.ui.openai.headerName")}>
                            <DebouncedTextField
                                ariaLabel={t("settings.ui.openai.headerName")}
                                className="min-h-7 w-full"
                                id={nameId}
                                initialValue={key}
                                onChange={(nextKey) => updateHeader(key, nextKey, value)}
                                placeholder={t("settings.ui.openai.headerName")}
                            />
                        </ProfileField>
                        <ProfileField htmlFor={valueId} label={t("settings.ui.openai.headerValue")}>
                            <DebouncedTextField
                                ariaLabel={t("settings.ui.openai.headerValue")}
                                className="min-h-7 w-full"
                                id={valueId}
                                initialValue={value}
                                onChange={(nextValue) => updateHeader(key, key, nextValue)}
                                placeholder={t("settings.ui.openai.headerValue")}
                            />
                        </ProfileField>
                        <ProfileActionRow className="justify-end xs:self-end">
                            <VSCodeButton onClick={() => updateHeader(key, "", "")}>{t("settings.ui.remove")}</VSCodeButton>
                        </ProfileActionRow>
                    </div>
                )
            })}
        </ProfileDisclosure>
    )
}

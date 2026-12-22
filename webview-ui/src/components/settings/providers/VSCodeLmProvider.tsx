import type { ReactNode } from "react"
import { ProviderForm } from "../profile-ui/ProviderForm"
// Mode import removed — no longer needed in profile-driven architecture

import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import type { ApiProfile } from "./ProviderProfile"

interface VSCodeLmProviderProps {
    showModelOptions?: boolean
    profile?: ApiProfile
    onUpdate?: (updates: Partial<ApiProfile>) => void
    capabilitySection?: ReactNode
}

/** VS Code LM provider: uses built-in VS Code language models. No API configuration needed. */
export const VSCodeLmProvider = ({ capabilitySection }: VSCodeLmProviderProps) => {
    const { t } = useUiTranslation()
    return (
        <ProviderForm>
            <p style={{ fontSize: "12px", color: "var(--vscode-descriptionForeground)" }}>{t("settings.ui.vscodeLm.help")}</p>
            {capabilitySection}
        </ProviderForm>
    )
}

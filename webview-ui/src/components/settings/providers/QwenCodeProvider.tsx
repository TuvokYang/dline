import { QwenCodeProviderConfig } from "@shared/proto/dline/provider/qwen_code"
import { resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import { VSCodeLink, VSCodeTextField } from "@vscode/webview-ui-toolkit/react"
import type { ReactNode } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ModelInfoView } from "../common/ModelInfoView"
import { ModelSelector } from "../common/ModelSelector"
import { ProfileSectionTitle } from "../profile-ui"
import { ProviderForm } from "../profile-ui/ProviderForm"
import type { ApiProfile } from "./ProviderProfile"
import { useProviderModels } from "./useProviderModels"

interface QwenCodeProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    capabilitySection?: ReactNode
    profile: ApiProfile
    onUpdate: (updates: Partial<ApiProfile>) => void
}

/** Qwen Code provider â€?all data from ApiProfile. qwenCodeOauthPath stored in providerConfig. */
export const QwenCodeProvider = ({ showModelOptions, isPopup, profile, onUpdate, capabilitySection }: QwenCodeProviderProps) => {
    const { t } = useUiTranslation()
    const { models, defaultModelId, options, catalogRefresh } = useProviderModels(profile)
    const pc = profile.qwenCode ?? QwenCodeProviderConfig.create()
    const modelInfo = resolveProfileModelInfo(profile, { models, defaultModelId })
    const modelId = modelInfo.id

    return (
        <ProviderForm>
            <ProfileSectionTitle>{t("settings.ui.qwenCode.title")}</ProfileSectionTitle>
            <VSCodeTextField
                onInput={(e: any) => onUpdate({ qwenCode: { ...pc, qwenCodeOauthPath: e.target.value } })}
                placeholder="~/.qwen/oauth_creds.json"
                style={{ width: "100%" }}
                value={pc.qwenCodeOauthPath ?? ""}>
                {t("settings.ui.qwenCode.path")}
            </VSCodeTextField>
            <p className="text-xs text-description">{t("settings.ui.qwenCode.pathHelp")}</p>
            <p className="text-xs text-description">{t("settings.ui.qwenCode.help")}</p>
            <p className="text-xs text-description">
                {t("settings.ui.qwenCode.steps")}
                <br />
                {t("settings.ui.qwenCode.install")}
                <br />
                {t("settings.ui.qwenCode.authenticate")}
                <br />
                {t("settings.ui.qwenCode.store")}
            </p>
            <VSCodeLink
                href="https://github.com/QwenLM/qwen-code/blob/main/README.md"
                style={{
                    color: "var(--vscode-textLink-foreground)",
                    display: "inline-block",
                    fontSize: "12px",
                }}>
                {t("settings.ui.setupInstructions")}
            </VSCodeLink>
            {showModelOptions && (
                <>
                    <ModelSelector
                        models={options}
                        onChange={(e) => {
                            const v = (e.target as HTMLSelectElement).value
                            onUpdate({ modelId: v, modelInfo: models[v] })
                        }}
                        refresh={catalogRefresh}
                        selectedModelId={modelId}
                    />
                    {capabilitySection}
                    <ModelInfoView isPopup={isPopup} modelInfo={modelInfo} selectedModelId={modelId} />
                </>
            )}
        </ProviderForm>
    )
}

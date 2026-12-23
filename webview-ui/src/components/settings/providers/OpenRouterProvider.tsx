import { EmptyRequest } from "@shared/proto/dline/common"
// Mode import removed — no longer needed in profile-driven architecture
import { VSCodeButton, VSCodeLink } from "@vscode/webview-ui-toolkit/react"
import type { ReactNode } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { AccountServiceClient } from "@/services/grpc-client"
import { formatCurrencyAmount } from "@/utils/currency"
import { useOpenRouterKeyInfo } from "../../ui/hooks/useOpenRouterKeyInfo"
import { DebouncedTextField } from "../common/DebouncedTextField"
import OpenRouterModelPicker from "../OpenRouterModelPicker"
import { ProfileSection } from "../profile-ui"
import { ProviderForm } from "../profile-ui/ProviderForm"
import type { ApiProfile } from "./ProviderProfile"

/** OpenRouter bills key credit in US dollars, independent of the selected model. */
const OPENROUTER_CREDIT_CURRENCY = "USD"

/**
 * Component to display OpenRouter balance information
 */
const OpenRouterBalanceDisplay = ({ apiKey }: { apiKey: string }) => {
    const { t } = useUiTranslation()
    const { data: keyInfo, isLoading, error } = useOpenRouterKeyInfo(apiKey)

    if (isLoading) {
        return <span style={{ fontSize: "12px", color: "var(--vscode-descriptionForeground)" }}>{t("settings.ui.loading")}</span>
    }

    if (error || !keyInfo || keyInfo.limit === null) {
        return null
    }

    const remainingBalance = keyInfo.limit - keyInfo.usage
    const formatCredit = (amount: number) => formatCurrencyAmount(amount, OPENROUTER_CREDIT_CURRENCY)
    const formattedBalance = formatCredit(remainingBalance)

    return (
        <VSCodeLink
            href="https://openrouter.ai/settings/keys"
            style={{
                fontSize: "12px",
                color: "var(--vscode-foreground)",
                textDecoration: "none",
                fontWeight: 500,
                paddingLeft: 4,
                cursor: "pointer",
            }}
            title={t("settings.ui.openrouter.balanceTooltip", {
                balance: formattedBalance,
                limit: formatCredit(keyInfo.limit),
                usage: formatCredit(keyInfo.usage),
            })}>
            {t("settings.ui.openrouter.balance", { balance: formattedBalance })}
        </VSCodeLink>
    )
}

/**
 * Props for the OpenRouterProvider component
 */
interface OpenRouterProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    profile: ApiProfile
    onUpdate: (updates: Partial<ApiProfile>) => void
    capabilitySection?: ReactNode
}

/**
 * The OpenRouter provider configuration component.
 * All data sourced from ApiProfile.
 */
export const OpenRouterProvider = ({
    showModelOptions,
    isPopup,
    profile,
    onUpdate,
    capabilitySection,
}: OpenRouterProviderProps) => {
    const { t } = useUiTranslation()
    const apiKey = profile.apiKey

    return (
        <ProviderForm>
            <ProfileSection>
                <DebouncedTextField
                    initialValue={apiKey}
                    onChange={(value) => onUpdate({ apiKey: value })}
                    placeholder={t("settings.ui.enterApiKey")}
                    style={{ width: "100%" }}
                    type="password">
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", width: "100%" }}>
                        <span style={{ fontWeight: 500 }}>{t("settings.ui.apiKey", { provider: "OpenRouter" })}</span>
                        {apiKey && <OpenRouterBalanceDisplay apiKey={apiKey} />}
                    </div>
                </DebouncedTextField>
                {!apiKey && (
                    <VSCodeButton
                        appearance="secondary"
                        className="self-start"
                        onClick={async () => {
                            try {
                                await AccountServiceClient.openrouterAuthClicked(EmptyRequest.create())
                            } catch (error) {
                                console.error("Failed to open OpenRouter auth:", error)
                            }
                        }}>
                        {t("settings.ui.openrouter.getKey")}
                    </VSCodeButton>
                )}
                <p className="m-0 text-xs text-description">{t("settings.ui.keyHelp")}</p>
            </ProfileSection>

            {showModelOptions && (
                <>
                    <OpenRouterModelPicker isPopup={isPopup} onUpdate={onUpdate} profile={profile} showProviderRouting={true} />
                    {capabilitySection}
                </>
            )}
        </ProviderForm>
    )
}

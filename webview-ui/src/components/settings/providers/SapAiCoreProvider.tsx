import { SapAiCoreModelsRequest } from "@shared/proto/dline/models"
import { SapAiCoreProviderConfig } from "@shared/proto/dline/provider/sapaicore"
import { resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import type { ReactNode } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ModelsServiceClient } from "@/services/grpc-client"
// Mode import removed — no longer needed in profile-driven architecture
import { ApiKeyField } from "../common/ApiKeyField"
import { DebouncedTextField } from "../common/DebouncedTextField"
import { ModelInfoView } from "../common/ModelInfoView"
import { ModelSelector } from "../common/ModelSelector"
import { ProviderForm } from "../profile-ui/ProviderForm"
import type { ApiProfile } from "./ProviderProfile"
import { useProviderModels } from "./useProviderModels"

interface SapAiCoreProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    profile: ApiProfile
    onUpdate: (updates: Partial<ApiProfile>) => void
    capabilitySection?: ReactNode
}

export const SapAiCoreProvider = ({
    showModelOptions,
    isPopup,
    profile,
    onUpdate,
    capabilitySection,
}: SapAiCoreProviderProps) => {
    const { t } = useUiTranslation()
    const pc = profile.sapaicore ?? SapAiCoreProviderConfig.create()
    const { clientId, clientSecret, tokenUrl, resourceGroup } = pc
    const baseUrl = profile.baseUrl
    const { models, defaultModelId, catalogRefresh } = useProviderModels(
        "sapaicore",
        clientId && clientSecret && baseUrl
            ? {
                  key: JSON.stringify([profile.id, baseUrl, clientId, clientSecret, tokenUrl, resourceGroup]),
                  refresh: () =>
                      ModelsServiceClient.getSapAiCoreModels(
                          SapAiCoreModelsRequest.create({ baseUrl, clientId, clientSecret, tokenUrl, resourceGroup }),
                      ),
              }
            : undefined,
    )
    const modelInfo = resolveProfileModelInfo(profile, { models, defaultModelId })
    const modelId = modelInfo.id

    const persistConfig = (key: string, value: string) => onUpdate({ sapaicore: { ...pc, [key]: value } })

    return (
        <ProviderForm>
            <DebouncedTextField
                initialValue={profile.baseUrl || ""}
                onChange={(value) => onUpdate({ baseUrl: value || undefined })}
                placeholder="https://api.ai.prod.us-east-1.aws.ml.hana.ondemand.com/v2"
                style={{ width: "100%" }}>
                <span style={{ fontWeight: 500 }}>{t("settings.ui.baseUrl")}</span>
            </DebouncedTextField>

            <DebouncedTextField
                ariaLabel={t("settings.ui.sap.clientId")}
                initialValue={(pc.clientId as string) ?? ""}
                onChange={(value) => persistConfig("clientId", value)}
                placeholder={t("settings.ui.sap.enterClientId")}
                style={{ width: "100%" }}>
                <span style={{ fontWeight: 500 }}>{t("settings.ui.sap.clientId")}</span>
            </DebouncedTextField>

            <DebouncedTextField
                ariaLabel={t("settings.ui.sap.clientSecret")}
                initialValue={(pc.clientSecret as string) ?? ""}
                onChange={(value) => persistConfig("clientSecret", value)}
                placeholder={t("settings.ui.sap.enterClientSecret")}
                style={{ width: "100%" }}
                type="password">
                <span style={{ fontWeight: 500 }}>{t("settings.ui.sap.clientSecret")}</span>
            </DebouncedTextField>

            <DebouncedTextField
                ariaLabel={t("settings.ui.sap.tokenUrl")}
                initialValue={(pc.tokenUrl as string) ?? ""}
                onChange={(value) => persistConfig("tokenUrl", value)}
                placeholder={t("settings.ui.sap.enterTokenUrl")}
                style={{ width: "100%" }}>
                <span style={{ fontWeight: 500 }}>{t("settings.ui.sap.tokenUrl")}</span>
            </DebouncedTextField>

            <ApiKeyField
                initialValue={profile.apiKey}
                onChange={(v) => onUpdate({ apiKey: v })}
                providerName="SAP AI Core"
                signupUrl="https://help.sap.com/docs/sap-ai-core/"
            />

            {showModelOptions && (
                <>
                    <ModelSelector
                        models={models}
                        onChange={(e) =>
                            onUpdate({
                                modelId: (e.target as HTMLSelectElement).value,
                                modelInfo: models[(e.target as HTMLSelectElement).value],
                            })
                        }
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

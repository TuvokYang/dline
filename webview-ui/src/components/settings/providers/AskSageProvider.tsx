// Mode import removed — no longer needed in profile-driven architecture
import { resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import { type ReactNode, useEffect } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ApiKeyField } from "../common/ApiKeyField"
import { DebouncedTextField } from "../common/DebouncedTextField"
import { ModelInfoView } from "../common/ModelInfoView"
import { ModelSelector } from "../common/ModelSelector"
import { ProviderForm } from "../profile-ui/ProviderForm"
import type { ApiProfile } from "./ProviderProfile"
import { useModelRefresh } from "./useModelRefresh"
import { useProviderModels } from "./useProviderModels"

interface AskSageProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    capabilitySection?: ReactNode
    profile: ApiProfile
    onUpdate: (updates: Partial<ApiProfile>) => void
}

/** AskSage provider �?all data from ApiProfile. baseUrl used for API URL. */
export const AskSageProvider = ({ showModelOptions, isPopup, profile, onUpdate, capabilitySection }: AskSageProviderProps) => {
    const { t } = useUiTranslation()
    const { models: askSageModels, defaultModelId: asksageDefaultModelId } = useProviderModels("asksage")

    const baseUrl = profile.baseUrl || "https://api.asksage.ai/server"
    const modelInfo = resolveProfileModelInfo(profile, { models: askSageModels, defaultModelId: asksageDefaultModelId })
    const modelId = modelInfo.id

    const { modelRefresh, value: listedIds } = useModelRefresh({
        key: baseUrl,
        load: async () => {
            const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/get-models`, {
                cache: "no-store",
                signal: AbortSignal.timeout(10_000),
            })
            if (!response.ok) throw new Error(`AskSage model listing failed (${response.status})`)
            const data = (await response.json()) as { response?: string[] }
            return new Set(data.response ?? [])
        },
    })
    const { onOpen } = modelRefresh
    useEffect(() => {
        if (showModelOptions) onOpen()
    }, [onOpen, showModelOptions])

    const listedModels = Object.entries(askSageModels).filter(([id]) => listedIds?.has(id))
    const availableModels = listedModels.length > 0 ? Object.fromEntries(listedModels) : askSageModels

    return (
        <ProviderForm>
            <ApiKeyField initialValue={profile.apiKey} onChange={(value) => onUpdate({ apiKey: value })} providerName="AskSage" />
            <DebouncedTextField
                initialValue={baseUrl}
                onChange={(value) => onUpdate({ baseUrl: value })}
                placeholder={t("settings.ui.asksage.enterUrl")}
                style={{ width: "100%" }}
                type="text">
                <span style={{ fontWeight: 500 }}>AskSage API URL</span>
            </DebouncedTextField>
            {showModelOptions && (
                <>
                    <ModelSelector
                        models={availableModels}
                        onChange={(event) => {
                            const id = (event.target as HTMLSelectElement).value
                            onUpdate({ modelId: id, modelInfo: availableModels[id] })
                        }}
                        refresh={modelRefresh}
                        selectedModelId={modelId}
                    />
                    {capabilitySection}
                    <ModelInfoView isPopup={isPopup} modelInfo={modelInfo} selectedModelId={modelId} />
                </>
            )}
        </ProviderForm>
    )
}

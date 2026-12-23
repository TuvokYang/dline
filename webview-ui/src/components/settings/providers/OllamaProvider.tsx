import { ModelEndpointRequest } from "@shared/proto/dline/models"
import { OllamaProviderConfig } from "@shared/proto/dline/provider/ollama"
import { mergeCapabilities } from "@shared/providers/effective-model-info"
// Mode import removed — no longer needed in profile-driven architecture
import { VSCodeLink } from "@vscode/webview-ui-toolkit/react"
import { type ReactNode, useCallback, useMemo } from "react"
import UseCustomPromptCheckbox from "@/components/settings/UseCustomPromptCheckbox"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ModelsServiceClient } from "@/services/grpc-client"
import { ApiKeyField } from "../common/ApiKeyField"
import { BaseUrlField } from "../common/BaseUrlField"
import { DebouncedTextField } from "../common/DebouncedTextField"
import { ModelRefreshButton } from "../common/ModelRefreshButton"
import OllamaModelPicker from "../OllamaModelPicker"
import { ProfileNotice } from "../profile-ui"
import { ProviderForm } from "../profile-ui/ProviderForm"
import { useApiConfigurationHandlers } from "../utils/useApiConfigurationHandlers"
import { getModelCompatibilityNotice } from "./modelCompatibilityNotice"
import type { ApiProfile } from "./ProviderProfile"
import { useModelProbe } from "./useModelProbe"

interface OllamaProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    profile: ApiProfile
    onUpdate: (updates: Partial<ApiProfile>) => void
    capabilitySection?: ReactNode
}

/** Ollama provider �?all data from ApiProfile. requestTimeoutMs from apiConfiguration (one of 6 remaining fields). */
export const OllamaProvider = ({
    showModelOptions,
    isPopup: _isPopup,
    profile,
    onUpdate,
    capabilitySection,
}: OllamaProviderProps) => {
    const { t } = useUiTranslation()
    const { apiConfiguration } = useExtensionState()
    const { handleFieldChange } = useApiConfigurationHandlers()
    const pc = profile.ollama ?? OllamaProviderConfig.create()

    const baseUrl = profile.baseUrl || ""
    const contextWindow = Number.parseInt(pc.ollamaApiOptionsCtxNum || "32768", 10)
    const compatibilityCapabilities = mergeCapabilities(profile.modelInfo?.capabilities, {
        ...(pc.capabilities ?? {}),
        ...(Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
    })
    const compatibilityNotice = getModelCompatibilityNotice({ capabilities: compatibilityCapabilities }, t)

    const probeOllamaModels = useCallback(
        async (forceRefresh: boolean) => {
            const response = await ModelsServiceClient.getOllamaModels(
                ModelEndpointRequest.create({ value: baseUrl, forceRefresh }),
            )
            return response?.values ?? []
        },
        [baseUrl],
    )

    const { models: probedModels, modelRefresh } = useModelProbe({
        credentialsKey: baseUrl,
        openKey: showModelOptions ? profile.id : undefined,
        enabled: true,
        probe: probeOllamaModels,
        selectedModelId: profile.modelId || undefined,
    })

    // The picker takes plain ids; the current selection is excluded so its
    // placeholder still reports when discovery returned nothing.
    const ollamaModels = useMemo(
        () => Object.keys(probedModels).filter((modelId) => modelId !== profile.modelId),
        [probedModels, profile.modelId],
    )

    return (
        <ProviderForm>
            <BaseUrlField
                initialValue={profile.baseUrl}
                onChange={(value) => onUpdate({ baseUrl: value || undefined })}
                placeholder={t("settings.ui.defaultValue", { value: "http://localhost:11434" })}
            />
            {profile.baseUrl && (
                <ApiKeyField
                    helpText={t("settings.ui.ollama.keyHelp")}
                    initialValue={profile.apiKey}
                    onChange={(value) => onUpdate({ apiKey: value })}
                    placeholder={t("settings.ui.optionalApiKey")}
                    providerName="Ollama"
                />
            )}
            <label htmlFor="ollama-model-selection">
                <span className="font-semibold">{t("settings.ui.model")}</span>
            </label>
            <div className="flex min-w-0 items-start gap-1.5">
                <div className="min-w-0 flex-1">
                    <OllamaModelPicker
                        ollamaModels={ollamaModels}
                        onFocus={modelRefresh.onOpen}
                        onModelChange={(modelId) => onUpdate({ modelId })}
                        placeholder={
                            ollamaModels.length > 0
                                ? t("settings.ui.searchSelectModel")
                                : t("settings.ui.example", { value: "llama3.1" })
                        }
                        selectedModelId={profile.modelId || ""}
                    />
                </div>
                <ModelRefreshButton onRefresh={modelRefresh.onRefresh} refreshing={modelRefresh.refreshing} />
            </div>
            {ollamaModels.length === 0 && (
                <p className="text-sm mt-1 text-description italic">{t("settings.ui.ollama.fetchError")}</p>
            )}
            {capabilitySection}
            <DebouncedTextField
                initialValue={pc.ollamaApiOptionsCtxNum || "32768"}
                onChange={(v) => onUpdate({ ollama: { ...pc, ollamaApiOptionsCtxNum: v ?? undefined } })}
                placeholder={t("settings.ui.example", { value: "32768" })}
                style={{ width: "100%" }}>
                <span className="font-semibold">{t("settings.ui.ollama.context")}</span>
            </DebouncedTextField>
            {showModelOptions && (
                <>
                    <DebouncedTextField
                        initialValue={apiConfiguration?.requestTimeoutMs ? String(apiConfiguration.requestTimeoutMs) : "30000"}
                        onChange={(value) => {
                            const n = Number.parseInt(value, 10)
                            if (!Number.isNaN(n) && n > 0) handleFieldChange("requestTimeoutMs", n)
                        }}
                        placeholder={t("settings.ui.ollama.timeoutDefault")}
                        style={{ width: "100%" }}>
                        <span className="font-semibold">{t("settings.ui.ollama.timeout")}</span>
                    </DebouncedTextField>
                    <p className="text-xs mt-0 text-description">{t("settings.ui.ollama.timeoutHelp")}</p>
                </>
            )}
            <UseCustomPromptCheckbox providerId="ollama" />
            <p className="text-xs text-description">
                {t("settings.ui.ollama.help")}{" "}
                <VSCodeLink
                    href="https://github.com/ollama/ollama/blob/main/README.md"
                    style={{ display: "inline", fontSize: "inherit" }}>
                    {t("settings.ui.ollama.guide")}
                </VSCodeLink>
            </p>
            {compatibilityNotice ? (
                <ProfileNotice title={compatibilityNotice.title} variant={compatibilityNotice.variant}>
                    {compatibilityNotice.message}
                </ProfileNotice>
            ) : null}
        </ProviderForm>
    )
}

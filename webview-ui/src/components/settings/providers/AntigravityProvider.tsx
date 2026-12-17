import { AntigravityAuthRequest, AntigravityAuthStatus, type AntigravityAuthStatusResponse } from "@shared/proto/dline/account"
import type { ModelCapabilities, ModelPricing } from "@shared/proto/dline/models/metadata"
import { AntigravityExecutionMode, AntigravityProviderConfig } from "@shared/proto/dline/provider/antigravity"
import { resolveAntigravityModel } from "@shared/providers/antigravity-model-info"
import { buildEffectiveModelInfo, mergeCapabilities, mergePricing } from "@shared/providers/effective-model-info"
import { hasBands } from "@shared/providers/pricing-shape"
import { resolveProfileModelId } from "@shared/providers/profile-model-info"
import { VSCodeCheckbox } from "@vscode/webview-ui-toolkit/react"
import { CheckCircle2Icon, CircleDashedIcon, LoaderIcon, TriangleAlertIcon } from "lucide-react"
import { type ReactNode, useCallback, useEffect, useId, useMemo, useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { AccountServiceClient } from "@/services/grpc-client"
import { DebouncedTextField } from "../common/DebouncedTextField"
import { ModelConfiguration } from "../common/ModelConfiguration"
import { ModelInfoView } from "../common/ModelInfoView"
import { ModelRefreshButton } from "../common/ModelRefreshButton"
import { ProfileActionRow, ProfileField, ProfileNotice, ProfileSection } from "../profile-ui"
import { ProviderForm } from "../profile-ui/ProviderForm"
import ThinkingControl from "../ThinkingControl"
import type { ApiProfile } from "./ProviderProfile"
import { ProviderUsage } from "./ProviderUsage"
import { usePendingProviderConfig } from "./usePendingProviderConfig"
import { useProviderModelOptions } from "./useProviderModelOptions"

const BUTTON_BASE_CLASS =
    "min-h-7 cursor-pointer rounded-xs border px-3 text-sm font-medium shadow-sm transition-colors disabled:cursor-default disabled:opacity-50"
const PRIMARY_BUTTON_CLASS = `${BUTTON_BASE_CLASS} border-button-background bg-button-background text-button-foreground hover:bg-button-background-hover disabled:hover:bg-button-background`
const SECONDARY_BUTTON_CLASS = `${BUTTON_BASE_CLASS} border-editor-widget-border bg-toolbar-hover/30 text-foreground hover:bg-toolbar-hover`
const DANGER_BUTTON_CLASS = `${BUTTON_BASE_CLASS} border-error/70 bg-error/15 text-error hover:bg-error/25 disabled:hover:bg-error/15`

interface AntigravityProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    profile: ApiProfile
    webTools?: ReactNode
    onUpdate: (updates: Partial<ApiProfile>) => void
}

function effectiveExecutionMode(config: AntigravityProviderConfig | undefined): AntigravityExecutionMode {
    const mode = config?.executionMode
    if (
        mode === AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_PROVIDER ||
        mode === AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT
    ) {
        return mode
    }
    return AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_PROVIDER
}

export const AntigravityProvider = ({
    showModelOptions,
    isPopup,
    profile,
    webTools,
    onUpdate: onUpdateProfile,
}: AntigravityProviderProps) => {
    const { t } = useUiTranslation()
    const propConfig = useMemo<AntigravityProviderConfig>(
        () =>
            profile.antigravity ??
            AntigravityProviderConfig.create({
                executionMode: AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_PROVIDER,
                disableTelemetry: true,
            }),
        [profile.antigravity],
    )
    const { config, latest, publish } = usePendingProviderConfig(profile.id, propConfig)
    const onUpdate = useCallback(
        (updates: Partial<ApiProfile>) => {
            if (updates.antigravity) {
                publish(updates.antigravity)
            }
            onUpdateProfile(updates)
        },
        [onUpdateProfile, publish],
    )

    const executionMode = effectiveExecutionMode(config)
    const isModeA = executionMode === AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_PROVIDER
    const customModelEnabled = config.customModelEnabled === true
    const modeId = useId()
    const modelSelectId = useId()
    const customModelId = useId()
    const binaryPathId = useId()
    const agentNameId = useId()

    const [authState, setAuthState] = useState<AntigravityAuthStatusResponse | undefined>(undefined)
    const [checkingAuth, setCheckingAuth] = useState(true)
    const [signingIn, setSigningIn] = useState(false)
    const [signingOut, setSigningOut] = useState(false)
    const [authNotice, setAuthNotice] = useState<string | undefined>(undefined)

    const refreshAuthStatus = useCallback(async () => {
        setCheckingAuth(true)
        try {
            const response = await AccountServiceClient.getAntigravityAuthStatus(
                AntigravityAuthRequest.create({
                    profileId: profile.id,
                    binaryPath: config.binaryPath?.trim() || undefined,
                }),
            )
            setAuthState(response)
            setAuthNotice(response.message?.trim() || undefined)
        } catch (error) {
            setAuthNotice(error instanceof Error ? error.message : String(error))
        } finally {
            setCheckingAuth(false)
        }
    }, [config.binaryPath, profile.id])

    useEffect(() => {
        void refreshAuthStatus()
    }, [refreshAuthStatus])

    const {
        models,
        options: modelOptions,
        defaultModelId: catalogDefaultModelId,
        modelRefresh,
    } = useProviderModelOptions({
        providerId: "antigravity",
        profileId: profile.id,
        checkOnOpen: showModelOptions && authState?.status === AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN,
        selectedModelId: resolveProfileModelId(profile),
    })

    const selectedModelId = resolveProfileModelId(
        profile,
        customModelEnabled ? undefined : { defaultModelId: catalogDefaultModelId },
    )
    const modelEntries = Object.values(modelOptions)
    const rawBaseModel = customModelEnabled
        ? profile.modelInfo?.id === selectedModelId
            ? profile.modelInfo
            : undefined
        : (modelOptions[selectedModelId] ??
          models[selectedModelId] ??
          (profile.modelInfo?.id === selectedModelId ? profile.modelInfo : undefined))
    const baseModel = resolveAntigravityModel(selectedModelId, rawBaseModel)
    const modelInfo = buildEffectiveModelInfo(selectedModelId, baseModel, {
        capabilities: isModeA ? config.capabilities : undefined,
        pricing: config.pricing,
        pricingTiersEnabled: config.pricingTiersEnabled,
    })
    const thinking = modelInfo.capabilities?.thinking

    const updateConfig = useCallback(
        (patch: Partial<AntigravityProviderConfig>, profilePatch?: Partial<ApiProfile>) => {
            const nextConfig = {
                ...latest(),
                ...patch,
            } as AntigravityProviderConfig
            onUpdate({
                antigravity: nextConfig,
                ...(profilePatch ?? {}),
            })
        },
        [latest, onUpdate],
    )

    const handleCapabilitiesUpdate = (updates: Partial<ModelCapabilities>) => {
        const base = latest()
        const merged = mergeCapabilities(base.capabilities, updates)
        const nextCapabilities: ModelCapabilities = { ...merged }
        for (const key of ["contextWindow", "maxTokens"] as const) {
            if (key in updates && !updates[key]) {
                delete (nextCapabilities as Record<string, unknown>)[key]
            }
        }
        const hasKeys = Object.values(nextCapabilities).some((val) => val !== undefined)
        updateConfig({ capabilities: hasKeys ? nextCapabilities : undefined })
    }

    const handlePricingUpdate = (updates: Partial<ModelPricing>) => {
        const base = latest()
        updateConfig({
            pricing: mergePricing(base.pricing, updates),
            ...(hasBands(updates) ? { pricingTiersEnabled: true } : {}),
        })
    }

    const handleSignIn = async () => {
        setSigningIn(true)
        try {
            const res = await AccountServiceClient.startAntigravitySignIn(
                AntigravityAuthRequest.create({
                    profileId: profile.id,
                    binaryPath: config.binaryPath?.trim() || undefined,
                }),
            )
            setAuthNotice(res.message?.trim() || undefined)
            await refreshAuthStatus()
            if (res.status === AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN) {
                modelRefresh.onRefresh()
            }
        } catch (error) {
            setAuthNotice(error instanceof Error ? error.message : String(error))
        } finally {
            setSigningIn(false)
        }
    }

    const handleSignOut = async () => {
        setSigningOut(true)
        try {
            const res = await AccountServiceClient.signOutAntigravity(
                AntigravityAuthRequest.create({
                    profileId: profile.id,
                    binaryPath: config.binaryPath?.trim() || undefined,
                }),
            )
            setAuthState(res)
            setAuthNotice(res.message?.trim() || undefined)
        } catch (error) {
            setAuthNotice(error instanceof Error ? error.message : String(error))
        } finally {
            setSigningOut(false)
        }
    }

    const status = authState?.status ?? AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_UNSPECIFIED
    const isSignedIn = status === AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN
    const isAttentionState =
        status === AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_CLI_MISSING ||
        status === AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_VERSION_TOO_OLD ||
        status === AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_KEYRING_LOCKED ||
        status === AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_ERROR

    const statusLabel = (() => {
        if (signingIn) return t("settings.ui.auth.signingIn")
        if (checkingAuth && !authState) return t("settings.ui.auth.checking")
        switch (status) {
            case AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN:
                return authState?.cliVersion
                    ? `${t("settings.ui.auth.signedIn")} (v${authState.cliVersion})`
                    : t("settings.ui.auth.signedIn")
            case AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_OUT:
                return t("settings.ui.auth.notSignedIn")
            case AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_CLI_MISSING:
                return t("settings.ui.auth.antigravityCliMissing")
            case AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_VERSION_TOO_OLD:
                return t("settings.ui.auth.antigravityCliVersionTooOld")
            case AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_KEYRING_LOCKED:
                return t("settings.ui.auth.antigravityKeyringLocked")
            case AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_ERROR:
                return t("settings.ui.auth.antigravityError")
            default:
                return t("settings.ui.auth.checking")
        }
    })()

    const busy = checkingAuth || signingIn || signingOut

    return (
        <ProviderForm>
            <ProfileSection aria-label={t("settings.ui.auth.antigravitySection")}>
                <div className="min-w-0 rounded-xs border border-editor-widget-border/60 bg-toolbar-hover/20 p-2">
                    <ProfileActionRow className="justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-1.5 text-xs text-description">
                            <span aria-hidden="true" className="flex shrink-0 items-center">
                                {checkingAuth || signingIn ? (
                                    <LoaderIcon className="size-3.5 animate-spin" />
                                ) : isAttentionState ? (
                                    <TriangleAlertIcon className="size-3.5 text-editor-warning-foreground" />
                                ) : isSignedIn ? (
                                    <CheckCircle2Icon className="size-3.5 text-success" />
                                ) : (
                                    <CircleDashedIcon className="size-3.5" />
                                )}
                            </span>
                            <span className="truncate">
                                {t("settings.ui.auth.providerStatus", { provider: "Antigravity", status: statusLabel })}
                            </span>
                        </span>
                        <span className="flex shrink-0 flex-wrap items-center gap-1.5">
                            <button
                                className={PRIMARY_BUTTON_CLASS}
                                disabled={busy || status === AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_CLI_MISSING}
                                onClick={() => void handleSignIn()}
                                type="button">
                                {isSignedIn ? t("settings.ui.auth.signInAgain") : t("settings.ui.auth.signIn")}
                            </button>
                            <button
                                className={SECONDARY_BUTTON_CLASS}
                                disabled={busy}
                                onClick={() => void refreshAuthStatus()}
                                type="button">
                                {t("settings.ui.auth.antigravityRefresh")}
                            </button>
                            {isSignedIn ? (
                                <button
                                    className={DANGER_BUTTON_CLASS}
                                    disabled={busy}
                                    onClick={() => void handleSignOut()}
                                    type="button">
                                    {t("settings.ui.auth.signOut")}
                                </button>
                            ) : null}
                        </span>
                    </ProfileActionRow>
                    {authNotice ? (
                        <ProfileNotice className="mt-2" variant={isAttentionState ? "warning" : "info"}>
                            {authNotice}
                        </ProfileNotice>
                    ) : null}
                    <p className="mt-2 mb-0 text-xs text-description">{t("settings.ui.auth.antigravityZeroTokenNote")}</p>
                    {isSignedIn ? <ProviderUsage enabled pollIntervalMs={null} profileId={profile.id} /> : null}
                </div>
            </ProfileSection>

            <ProfileField
                description={
                    executionMode === AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT
                        ? t("settings.ui.antigravity.modeDelegatedSubagentHelp")
                        : t("settings.ui.antigravity.modeProviderHelp")
                }
                htmlFor={modeId}
                label={t("settings.ui.antigravity.executionMode")}>
                <select
                    aria-label={t("settings.ui.antigravity.executionMode")}
                    className="min-h-7 w-full rounded-xs border border-input-border bg-input-background px-2 text-sm text-foreground"
                    id={modeId}
                    onChange={(event) => {
                        const nextMode = Number(event.target.value) as AntigravityExecutionMode
                        const usedForPatch =
                            nextMode === AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT
                                ? { usedFor: ["subagents"] }
                                : executionMode === AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT &&
                                    nextMode === AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_PROVIDER
                                  ? { usedFor: ["act", "plan", "subagents"] }
                                  : undefined
                        updateConfig({ executionMode: nextMode }, usedForPatch)
                    }}
                    value={String(executionMode)}>
                    <option value={String(AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_PROVIDER)}>
                        {t("settings.ui.antigravity.modeProvider")}
                    </option>
                    <option value={String(AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT)}>
                        {t("settings.ui.antigravity.modeDelegatedSubagent")}
                    </option>
                </select>
            </ProfileField>

            {showModelOptions ? (
                <>
                    <VSCodeCheckbox
                        checked={customModelEnabled}
                        onChange={(event: Event | React.FormEvent<HTMLElement>) =>
                            updateConfig({ customModelEnabled: (event.target as HTMLInputElement | null)?.checked === true })
                        }>
                        {t("settings.ui.customModelId")}
                    </VSCodeCheckbox>

                    {customModelEnabled ? (
                        <ProfileField htmlFor={customModelId} label={t("settings.ui.modelId")}>
                            <DebouncedTextField
                                ariaLabel={t("settings.ui.modelId")}
                                className="w-full"
                                id={customModelId}
                                initialValue={profile.modelId ?? ""}
                                onChange={(value) => onUpdate({ modelId: value, modelInfo: undefined })}
                                placeholder={t("settings.ui.enterModelId")}
                            />
                        </ProfileField>
                    ) : (
                        <ProfileField htmlFor={modelSelectId} label={t("settings.ui.model")}>
                            <div className="flex min-w-0 items-center gap-1.5">
                                <select
                                    aria-label={t("settings.ui.model")}
                                    className="min-h-7 min-w-0 flex-1 rounded-xs border border-input-border bg-input-background px-2 text-sm text-foreground"
                                    id={modelSelectId}
                                    onChange={(event) => {
                                        const nextId = event.target.value
                                        onUpdate({
                                            modelId: nextId,
                                            ...(modelOptions[nextId]
                                                ? { modelInfo: modelOptions[nextId] }
                                                : { modelInfo: undefined }),
                                        })
                                    }}
                                    onFocus={modelRefresh.onOpen}
                                    onPointerDown={modelRefresh.onOpen}
                                    value={selectedModelId}>
                                    <option value="">{t("settings.ui.selectModel")}</option>
                                    {modelEntries.map((model) => (
                                        <option key={model.id} value={model.id}>
                                            {model.name || model.id}
                                        </option>
                                    ))}
                                </select>
                                <ModelRefreshButton
                                    label={t("settings.ui.antigravity.refreshModels")}
                                    onRefresh={modelRefresh.onRefresh}
                                    refreshing={modelRefresh.refreshing}
                                />
                            </div>
                        </ProfileField>
                    )}

                    <ThinkingControl
                        defaultEffort={thinking?.defaultEffort}
                        defaultEnabled={thinking?.defaultEnabled}
                        disableSupported={thinking?.canDisable !== false}
                        effortOptions={thinking?.effortLevels}
                        mode="effort-only"
                        onReasoningConfigUpdate={(reasoning) => updateConfig({ reasoning })}
                        reasoningConfig={config.reasoning}
                        showModeSelector={false}
                    />

                    <ModelConfiguration
                        capabilities={isModeA ? config.capabilities : undefined}
                        capabilityControls={isModeA ? webTools : undefined}
                        defaults={baseModel}
                        fields={{
                            capabilities: isModeA ? ["contextWindow", "maxTokens"] : [],
                            pricing: ["inputPrice", "outputPrice", "cacheWritesPrice", "cacheReadsPrice", "pricingTiers"],
                        }}
                        key={`${profile.id}:${selectedModelId}`}
                        onCapabilitiesUpdate={handleCapabilitiesUpdate}
                        onPricingReset={() => updateConfig({ pricing: undefined, pricingTiersEnabled: undefined })}
                        onPricingUpdate={handlePricingUpdate}
                        pricing={config.pricing}
                        pricingTiersEnabled={config.pricingTiersEnabled === true}
                        tiersEditable={true}
                    />

                    <ModelInfoView isPopup={isPopup} modelInfo={modelInfo} selectedModelId={selectedModelId} />
                </>
            ) : null}

            <ProfileField htmlFor={binaryPathId} label={t("settings.ui.antigravity.binaryPath")}>
                <input
                    aria-label={t("settings.ui.antigravity.binaryPath")}
                    className="min-h-7 w-full rounded-xs border border-input-border bg-input-background px-2 text-sm text-foreground"
                    id={binaryPathId}
                    onChange={(event) => updateConfig({ binaryPath: event.target.value || undefined })}
                    placeholder={authState?.binaryPath || t("settings.ui.antigravity.binaryPathPlaceholder")}
                    type="text"
                    value={config.binaryPath ?? ""}
                />
            </ProfileField>

            <ProfileField htmlFor={agentNameId} label={t("settings.ui.antigravity.agentName")}>
                <input
                    aria-label={t("settings.ui.antigravity.agentName")}
                    className="min-h-7 w-full rounded-xs border border-input-border bg-input-background px-2 text-sm text-foreground"
                    id={agentNameId}
                    onChange={(event) => updateConfig({ agentName: event.target.value || undefined })}
                    placeholder={t("settings.ui.antigravity.agentNamePlaceholder")}
                    type="text"
                    value={config.agentName ?? ""}
                />
            </ProfileField>

            <div className="flex flex-col gap-1.5 text-sm">
                <label className="flex cursor-pointer items-center gap-2">
                    <input
                        checked={config.enableSandbox === true}
                        className="w-3.5 h-3.5"
                        onChange={(event) => updateConfig({ enableSandbox: event.target.checked })}
                        type="checkbox"
                    />
                    <span>{t("settings.ui.antigravity.enableSandbox")}</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2">
                    <input
                        checked={config.disableTelemetry !== false}
                        className="w-3.5 h-3.5"
                        onChange={(event) => updateConfig({ disableTelemetry: event.target.checked })}
                        type="checkbox"
                    />
                    <span>{t("settings.ui.antigravity.disableTelemetry")}</span>
                </label>
            </div>
        </ProviderForm>
    )
}

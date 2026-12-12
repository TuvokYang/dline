import { GPT_IMAGE_2_SUBSCRIPTION_MODEL_ID } from "@shared/image-generation"
import { ApiFormat, type ThinkingConfig } from "@shared/proto/dline/models/metadata"
import { type ImageGenerationProfile, ImageGenerationSource } from "@shared/proto/dline/profile"
import { AnthropicProviderConfig } from "@shared/proto/dline/provider/anthropic"
import { AntigravityExecutionMode } from "@shared/proto/dline/provider/antigravity"
import type { ReasoningConfig } from "@shared/proto/dline/provider/common"
import { PROFILE_PROVIDER_KEYS, resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import { resolvePrimaryCatalogKey } from "@shared/providers/provider-catalog-key"
import { clampThinkingBudget, resolveThinkingBudgetBounds } from "@shared/providers/thinking-budget"
import type { Mode } from "@shared/storage/types"
import { resolveProfileReasoningConfig, resolveTaskThinkingConfig } from "@shared/task-reasoning"
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react"
import type { ReactNode } from "react"
import type { UiTranslator } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { getCurrencySymbol } from "@/utils/currency"
import { ProfileField, ProfileForm, ProfileSection } from "../profile-ui"
import { formatReasoningEffort } from "../utils/uiLabels"
import { formatDeepSeekThinkingSummary } from "./deepseek-thinking"
import { ProfileCapabilityIcons } from "./ProfileCapabilityIcons"
import { ProfileUsageBadges } from "./ProfileUsageBadges"
import { type ApiProfile, defaultProviderConfig } from "./ProviderProfile"
import ApiProfileEditor from "./ProviderProfileEditor"
import { profileDisplayName } from "./profileDisplayName"
import { getCachedProviderDefaultImageModelId, getCachedProviderDefaultModelId, useProviderModels } from "./useProviderModels"
import { WebToolsModeControl } from "./WebToolsModeControl"

function formatThinkingSummary(t: UiTranslator, reasoning: ReasoningConfig | undefined, thinking: ThinkingConfig | undefined) {
    if (thinking?.supported !== true || (thinking.mode !== "effort" && thinking.mode !== "budget")) return undefined
    const effort = reasoning?.effort?.trim()
    const required = thinking.canDisable === false
    const disabled =
        reasoning?.enableThinking === false ||
        effort === "none" ||
        (thinking.mode === "budget" && reasoning?.thinkingBudget === 0)
    if (disabled && !required) return t("settings.ui.thinkingOff")

    if (thinking.mode === "budget") {
        if (!resolveThinkingBudgetBounds(thinking)) return undefined
        const budget = disabled ? undefined : clampThinkingBudget(reasoning?.thinkingBudget ?? 0, thinking)
        const enabled = required || (reasoning?.enableThinking ?? (budget !== undefined || thinking.defaultEnabled === true))
        if (!enabled) return undefined
        return budget !== undefined
            ? t("settings.ui.thinkingTokens", { count: budget.toLocaleString() })
            : t("settings.ui.thinkingBudgetSummary")
    }

    const levels = thinking.effortLevels ?? []
    const legalEffort = !disabled && effort && levels.includes(effort) ? effort : undefined
    const enabled = required || (reasoning?.enableThinking ?? (legalEffort !== undefined || thinking.defaultEnabled === true))
    if (!enabled) return undefined
    const defaultEffort =
        !disabled && thinking.defaultEffort && levels.includes(thinking.defaultEffort) ? thinking.defaultEffort : undefined
    const selectedEffort = legalEffort ?? defaultEffort
    return selectedEffort
        ? t("settings.ui.thinkingEffort", { effort: formatReasoningEffort(t, selectedEffort) })
        : t("settings.ui.thinkingOn")
}

interface ApiProfileCardProps {
    profile: ApiProfile
    isExpanded: boolean
    editMode: boolean
    currentMode: Mode
    providerOptions: readonly { value: string; label: string }[]
    imageProfiles: ImageGenerationProfile[]
    imageGenerationEnabled: boolean
    onToggleExpand: () => void
    onDelete: () => void
    onUpdate: (updates: Partial<ApiProfile>) => void
    selected?: boolean
    onToggleSelect?: () => void
    dragHandle?: ReactNode
}

/**
 * Collapsible card. Collapsed shows summary, expanded delegates to ApiProfileEditor.
 */
const ApiProfileCard: React.FC<ApiProfileCardProps> = ({
    profile,
    isExpanded,
    editMode,
    providerOptions,
    imageProfiles = [],
    imageGenerationEnabled,
    onToggleExpand,
    onUpdate,
    selected,
    onToggleSelect,
    dragHandle,
}) => {
    const { t } = useUiTranslation()
    const hasProvider = !!profile.provider
    const providerLabel = hasProvider ? profile.provider : t("settings.ui.selectProvider")
    const modelLabel = profile.modelId || (hasProvider ? t("settings.ui.selectModel") : "")
    const profileName = profileDisplayName(profile, t)
    const currentCatalog = useProviderModels(profile.provider ? resolvePrimaryCatalogKey(profile.provider) : "")
    const source =
        profile.imageSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_SUBSCRIPTION ||
        profile.imageSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_API ||
        profile.imageSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_INDEPENDENT ||
        profile.imageSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_HOSTED
            ? profile.imageSource
            : ImageGenerationSource.IMAGE_GENERATION_SOURCE_UNSPECIFIED
    const selectedImageProfile = imageProfiles.find((candidate) => candidate.id === profile.imageProfileId && candidate.enabled)
    const keepsAzureImageSource =
        profile.provider === "azure-openai" &&
        source !== ImageGenerationSource.IMAGE_GENERATION_SOURCE_INDEPENDENT &&
        source !== ImageGenerationSource.IMAGE_GENERATION_SOURCE_UNSPECIFIED
    const imageProvider =
        source === ImageGenerationSource.IMAGE_GENERATION_SOURCE_INDEPENDENT
            ? selectedImageProfile?.provider || ""
            : keepsAzureImageSource
              ? "openai"
              : profile.provider || ""
    const selectedCatalog = useProviderModels(imageProvider ? resolvePrimaryCatalogKey(imageProvider) : "")
    const hasIndependent = imageProfiles.some((candidate) => candidate.enabled)
    const imageModels = Object.fromEntries(
        Object.entries(selectedCatalog.imageModels).filter(([modelId]) => modelId !== GPT_IMAGE_2_SUBSCRIPTION_MODEL_ID),
    )
    const defaultImageModelId = selectedCatalog.defaultImageModelId
    const effectiveImageModelId =
        profile.imageModelId && imageModels[profile.imageModelId] ? profile.imageModelId : defaultImageModelId
    const models = currentCatalog.models
    const catalogModelInfo = models[profile.modelId]
    const selectedModelInfo = resolveProfileModelInfo(profile, currentCatalog)
    const selectedApiFormat = profile.openai?.apiFormat ?? profile.modelInfo?.apiFormats?.[0] ?? catalogModelInfo?.apiFormats?.[0]
    const supportsResponses = selectedApiFormat === ApiFormat.OPENAI_RESPONSES
    const hasCurrentImageCatalog =
        Object.keys(currentCatalog.imageModels).length > 0 && Boolean(currentCatalog.defaultImageModelId)
    const supportsGptSubscription =
        (((profile.provider === "openai" && supportsResponses) || profile.provider === "openai-codex") &&
            hasCurrentImageCatalog) ||
        (keepsAzureImageSource && source === ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_SUBSCRIPTION)
    const supportsGptApi =
        (profile.provider === "openai" && hasCurrentImageCatalog) ||
        (keepsAzureImageSource && source === ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_API)
    const supportsHosted =
        (((profile.provider === "openai" && supportsResponses) || profile.provider === "openai-codex") &&
            hasCurrentImageCatalog) ||
        (keepsAzureImageSource && source === ImageGenerationSource.IMAGE_GENERATION_SOURCE_HOSTED)

    const isAntigravityDelegatedSubagent =
        profile.provider === "antigravity" &&
        profile.antigravity?.executionMode === AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT
    const effectiveUsedFor = isAntigravityDelegatedSubagent ? ["subagents"] : profile.usedFor

    const toggleUse = (mode: "act" | "plan" | "subagents"): void => {
        if (isAntigravityDelegatedSubagent) return
        onUpdate({
            usedFor: profile.usedFor.includes(mode)
                ? profile.usedFor.filter((item) => item !== mode)
                : [...profile.usedFor, mode],
        })
    }

    // Build detailed tooltip from modelInfo
    const info = selectedModelInfo
    const reasoning = resolveProfileReasoningConfig(profile)
    const thinking = resolveTaskThinkingConfig(info?.capabilities)
    const thinkingSummary =
        profile.provider === "deepseek"
            ? formatDeepSeekThinkingSummary(reasoning, thinking, t)
            : formatThinkingSummary(t, reasoning, thinking)
    const subtitle = [providerLabel, modelLabel, thinkingSummary].filter(Boolean).join(" · ")
    const displayLine = [profileName, subtitle].filter(Boolean).join(" · ")
    const tooltipLines: string[] = [displayLine]
    if (info) {
        const mi = info
        if (mi.capabilities?.contextWindow)
            tooltipLines.push(t("settings.ui.contextTokens", { count: mi.capabilities.contextWindow.toLocaleString() }))
        if (mi.capabilities?.maxTokens)
            tooltipLines.push(t("settings.ui.outputTokens", { count: mi.capabilities.maxTokens.toLocaleString() }))
        if (mi.pricing?.strategy?.flat) {
            const prices = mi.pricing.strategy.flat.prices
            const symbol = mi.pricing.currency?.trim() ? getCurrencySymbol(mi.pricing.currency) : ""
            const input = prices?.inputPrice === undefined ? "—" : `${symbol}${prices.inputPrice}`
            const output = prices?.outputPrice === undefined ? "—" : `${symbol}${prices.outputPrice}`
            tooltipLines.push(t("settings.ui.priceSummary", { input, output }))
        }
        if (mi.capabilities?.supportsReasoning)
            tooltipLines.push(
                t("settings.ui.reasoningSummary", {
                    levels:
                        mi.capabilities.thinking?.effortLevels?.map((effort) => formatReasoningEffort(t, effort)).join(", ") ||
                        t("settings.ui.supported").toLowerCase(),
                }),
            )
        if (mi.capabilities?.supportsImages) tooltipLines.push(t("settings.ui.imagesSupported"))
        if (mi.capabilities?.supportsPromptCache) tooltipLines.push(t("settings.ui.cacheSupported"))
        if (mi.description) tooltipLines.push(mi.description)
    }
    const cardTooltip = tooltipLines.join("\n")

    return (
        <div className="mb-1.5 border-b border-editor-widget-border/35" data-testid="api-profile-card">
            <div
                className="flex min-w-0 items-start gap-1 px-1 py-1 hover:bg-(--vscode-list-hoverBackground)"
                title={cardTooltip}>
                {editMode ? (
                    <input
                        aria-label={t("settings.ui.selectProfile", { name: profileName })}
                        checked={selected ?? false}
                        className="size-4 shrink-0 cursor-pointer"
                        onChange={() => onToggleSelect?.()}
                        type="checkbox"
                    />
                ) : null}
                {dragHandle}
                <button
                    aria-label={
                        isExpanded
                            ? t("settings.ui.collapseProfile", { name: profileName })
                            : t("settings.ui.expandProfile", { name: profileName })
                    }
                    className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent text-description hover:bg-toolbar-hover hover:text-foreground"
                    onClick={onToggleExpand}
                    type="button">
                    {isExpanded ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
                </button>
                <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 py-0.5">
                    {editMode || isExpanded ? (
                        <input
                            aria-label={t("settings.ui.profileName")}
                            className="col-span-2 min-h-7 min-w-0 w-full max-w-80 justify-self-start bg-transparent px-1 text-sm font-medium text-foreground outline-none focus:bg-input-background focus:ring-1 focus:ring-border xs:col-span-1 xs:col-start-1 xs:row-start-1"
                            defaultValue={profile.name}
                            key={`${profile.id}:${profile.name}`}
                            onBlur={(event) => {
                                if (event.target.value !== profile.name) onUpdate({ name: event.target.value })
                            }}
                            placeholder={profileName}
                        />
                    ) : (
                        <span className="col-span-2 truncate text-sm font-medium leading-5 text-foreground xs:col-span-1 xs:col-start-1 xs:row-start-1">
                            {profileName}
                        </span>
                    )}
                    <span className="col-start-1 row-start-2 min-w-0 truncate text-xs leading-5 text-description xs:col-span-2">
                        {subtitle}
                    </span>
                    <div
                        className="col-start-2 row-start-2 ml-auto flex min-w-0 shrink-0 items-center justify-end gap-1 xs:row-start-1"
                        data-testid="profile-summary-tail">
                        <ProfileUsageBadges usedFor={effectiveUsedFor} />
                        <ProfileCapabilityIcons capabilities={info?.capabilities} />
                    </div>
                </div>
            </div>

            {/* Expanded: delegate to ApiProfileEditor */}
            {isExpanded && (
                <ProfileForm className="border-t border-editor-widget-border/30 px-3 pb-3 pt-3">
                    <ProfileField htmlFor={`profile-provider-${profile.id}`} label={t("settings.ui.provider")}>
                        <select
                            aria-label={t("settings.ui.provider")}
                            className="min-h-7 w-full rounded-xs border border-input-border bg-input-background px-2 text-sm"
                            id={`profile-provider-${profile.id}`}
                            onChange={(e) => {
                                const provider = e.target.value
                                const keepsIndependentSource =
                                    profile.imageSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_INDEPENDENT
                                const keepsOpenAISource =
                                    (provider === "openai" &&
                                        (profile.imageSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_SUBSCRIPTION ||
                                            profile.imageSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_API ||
                                            profile.imageSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_HOSTED)) ||
                                    (provider === "openai-codex" &&
                                        (profile.imageSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_SUBSCRIPTION ||
                                            profile.imageSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_HOSTED))
                                const imageSource =
                                    keepsIndependentSource || keepsOpenAISource
                                        ? profile.imageSource
                                        : ImageGenerationSource.IMAGE_GENERATION_SOURCE_UNSPECIFIED
                                const imageModelId =
                                    imageSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_INDEPENDENT
                                        ? profile.imageModelId
                                        : imageSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_SUBSCRIPTION ||
                                            imageSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_API
                                          ? getCachedProviderDefaultImageModelId(provider)
                                          : undefined
                                const updates = {
                                    provider,
                                    apiKey: "",
                                    baseUrl: undefined,
                                    modelId: getCachedProviderDefaultModelId(resolvePrimaryCatalogKey(provider)),
                                    imageSource,
                                    imageProfileId: keepsIndependentSource ? profile.imageProfileId : undefined,
                                    imageModelId: imageModelId || undefined,
                                    usedFor: profile.usedFor,
                                    modelInfo: undefined,
                                    name: "",
                                } as Partial<ApiProfile> & Record<string, unknown>
                                for (const key of Object.values(PROFILE_PROVIDER_KEYS)) {
                                    if (key) updates[key] = undefined
                                }
                                if (e.target.value === "anthropic") {
                                    updates.anthropic = AnthropicProviderConfig.create({ enableLongContext: true })
                                }
                                Object.assign(updates, defaultProviderConfig(provider))
                                onUpdate(updates)
                            }}
                            value={profile.provider}>
                            <option value="">{t("settings.ui.selectProvider")}</option>
                            {providerOptions.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                </option>
                            ))}
                        </select>
                    </ProfileField>

                    {hasProvider &&
                        profile.provider !== "openai" &&
                        profile.provider !== "deepseek" &&
                        !isAntigravityDelegatedSubagent && (
                            <WebToolsModeControl
                                onChange={(webToolsMode) => onUpdate({ webToolsMode })}
                                value={profile.webToolsMode}
                            />
                        )}

                    <ProfileSection aria-label={t("settings.ui.profileUsage")}>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                            {(["act", "plan", "subagents"] as const).map((mode) => {
                                const checked = effectiveUsedFor.includes(mode)
                                return (
                                    <label
                                        className={`flex items-center gap-1 text-sm ${isAntigravityDelegatedSubagent ? "cursor-default opacity-70" : "cursor-pointer"}`}
                                        key={mode}>
                                        <input
                                            checked={checked}
                                            className="w-3 h-3"
                                            disabled={isAntigravityDelegatedSubagent}
                                            onChange={() => toggleUse(mode)}
                                            type="checkbox"
                                        />
                                        <span>
                                            {mode === "act"
                                                ? t("settings.ui.act")
                                                : mode === "plan"
                                                  ? t("settings.ui.plan")
                                                  : t("settings.ui.subagents")}
                                        </span>
                                    </label>
                                )
                            })}
                        </div>
                        {isAntigravityDelegatedSubagent ? (
                            <p className="mt-1 mb-0 text-xs text-description">
                                {t("settings.ui.antigravity.delegatedUsageLocked")}
                            </p>
                        ) : null}
                    </ProfileSection>

                    {imageGenerationEnabled ? (
                        <ProfileSection aria-label={t("settings.ui.imageSource")}>
                            <ProfileField label={t("settings.ui.imageSource")}>
                                <select
                                    aria-label={t("settings.ui.imageSource")}
                                    className="min-h-7 w-full rounded-xs border border-input-border bg-input-background px-2 text-sm"
                                    onChange={(event) => {
                                        const nextSource = Number(event.target.value) as ImageGenerationSource
                                        const independent = imageProfiles.find((candidate) => candidate.enabled)
                                        const provider =
                                            nextSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_SUBSCRIPTION ||
                                            nextSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_API
                                                ? profile.provider
                                                : nextSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_INDEPENDENT
                                                  ? independent?.provider
                                                  : undefined
                                        onUpdate({
                                            imageSource: nextSource,
                                            imageProfileId:
                                                nextSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_INDEPENDENT
                                                    ? independent?.id
                                                    : undefined,
                                            imageModelId:
                                                nextSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_SUBSCRIPTION ||
                                                nextSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_API ||
                                                nextSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_INDEPENDENT
                                                    ? getCachedProviderDefaultImageModelId(provider || "") || undefined
                                                    : undefined,
                                        })
                                    }}
                                    value={source}>
                                    <option value={ImageGenerationSource.IMAGE_GENERATION_SOURCE_UNSPECIFIED}>
                                        {t("settings.ui.none")}
                                    </option>
                                    {supportsGptSubscription ? (
                                        <option value={ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_SUBSCRIPTION}>
                                            {t("settings.ui.gptSubscription")}
                                        </option>
                                    ) : null}
                                    {supportsGptApi ? (
                                        <option value={ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_API}>GPT API</option>
                                    ) : null}
                                    {hasIndependent ? (
                                        <option value={ImageGenerationSource.IMAGE_GENERATION_SOURCE_INDEPENDENT}>
                                            {t("settings.ui.independent")}
                                        </option>
                                    ) : null}
                                    {supportsHosted ? (
                                        <option value={ImageGenerationSource.IMAGE_GENERATION_SOURCE_HOSTED}>
                                            {t("settings.ui.hosted")}
                                        </option>
                                    ) : null}
                                </select>
                            </ProfileField>
                            {source === ImageGenerationSource.IMAGE_GENERATION_SOURCE_INDEPENDENT ? (
                                <ProfileField label={t("settings.ui.imageProfile")}>
                                    <select
                                        aria-label={t("settings.ui.imageProfile")}
                                        className="min-h-7 w-full rounded-xs border border-input-border bg-input-background px-2 text-sm"
                                        onChange={(event) => {
                                            const selected = imageProfiles.find(
                                                (candidate) => candidate.id === event.target.value,
                                            )
                                            onUpdate({
                                                imageProfileId: selected?.id,
                                                imageModelId:
                                                    getCachedProviderDefaultImageModelId(selected?.provider || "") || undefined,
                                            })
                                        }}
                                        value={selectedImageProfile?.id || ""}>
                                        <option value="">{t("settings.ui.selectImageProfile")}</option>
                                        {imageProfiles
                                            .filter((candidate) => candidate.enabled)
                                            .map((candidate) => (
                                                <option key={candidate.id} value={candidate.id}>
                                                    {candidate.name}
                                                </option>
                                            ))}
                                    </select>
                                </ProfileField>
                            ) : null}
                            {source === ImageGenerationSource.IMAGE_GENERATION_SOURCE_HOSTED ? (
                                <p className="m-0 text-xs text-description">
                                    {profile.provider === "openai-codex"
                                        ? t("settings.ui.hostedCodexHelp")
                                        : t("settings.ui.hostedApiHelp")}
                                </p>
                            ) : source === ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_SUBSCRIPTION ||
                              source === ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_API ||
                              source === ImageGenerationSource.IMAGE_GENERATION_SOURCE_INDEPENDENT ? (
                                <ProfileField label={t("settings.ui.imageModel")}>
                                    <select
                                        aria-label={t("settings.ui.imageModel")}
                                        className="min-h-7 w-full rounded-xs border border-input-border bg-input-background px-2 text-sm"
                                        onChange={(event) => onUpdate({ imageModelId: event.target.value })}
                                        value={effectiveImageModelId || ""}>
                                        {Object.entries(imageModels).map(([modelId, model]) => (
                                            <option key={modelId} value={modelId}>
                                                {model.name || modelId}
                                            </option>
                                        ))}
                                    </select>
                                </ProfileField>
                            ) : null}
                        </ProfileSection>
                    ) : null}

                    {hasProvider ? (
                        <ProfileSection>
                            <ApiProfileEditor isPopup={false} onUpdateProfile={onUpdate} profile={profile} />
                        </ProfileSection>
                    ) : null}
                </ProfileForm>
            )}
        </div>
    )
}

export default ApiProfileCard

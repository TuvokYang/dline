import type { ModelInfo } from "@shared/proto/dline/models"
import { type ApiFormat, type ModelCapabilities, type ModelPricing, ServerTool } from "@shared/proto/dline/models/metadata"
import { nativeToolSupport } from "@shared/providers/api-format"
import type { PricingShapeKind } from "@shared/providers/pricing-shape"
import { declaredServerTools, isServerToolEnabled, withServerToolSwitch } from "@shared/providers/server-tool-switches"
import { VSCodeCheckbox } from "@vscode/webview-ui-toolkit/react"
import { type ReactNode, useEffect, useId, useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ProfileDisclosure, ProfileField, ProfileInlineGrid, ProfileSection, ProfileSectionTitle } from "../profile-ui"
import { supportsBrowserUse } from "../utils/pricingUtils"
import { DebouncedTextField } from "./DebouncedTextField"
import { ContextTierEditor } from "./ModelTierEditor"
import { PricingEditor } from "./PricingEditor"

const BUILT_IN_CONTEXT_WINDOW = 128_000
const BUILT_IN_MAX_TOKENS = 8_192

type CapabilityCheckField =
    | "supportsImages"
    | "supportsPromptCache"
    | "supportsTools"
    | "hostedWebSearchEnabled"
    | "hostedWebFetchEnabled"
    | "supportsBrowserAction"

type HostedToolCheckField = "hostedWebSearchEnabled" | "hostedWebFetchEnabled"

const HOSTED_TOOL_BY_CHECK: Readonly<Record<HostedToolCheckField, ServerTool>> = {
    hostedWebSearchEnabled: ServerTool.WEB_SEARCH,
    hostedWebFetchEnabled: ServerTool.WEB_FETCH,
}

const fieldControlClass = "min-h-7 w-full"

/**
 * Props for the ModelConfiguration component
 */
interface ModelConfigurationProps {
    apiFormat?: ApiFormat
    // Provider capability overrides edited by this component.
    capabilities?: ModelCapabilities

    // Provider pricing overrides edited by this component.
    pricing?: ModelPricing

    // Update callback for provider capabilities.
    onCapabilitiesUpdate: (updates: Partial<ModelCapabilities>) => void

    // Update callback for provider pricing.
    onPricingUpdate: (updates: Partial<ModelPricing>) => void
    onPricingReset?: () => void
    fixedPricingShape?: PricingShapeKind
    peakOffPeakLabels?: boolean

    // Hosted server tools the user switched off for this profile. Absent means
    // "follow the model declaration", which is why an empty list is meaningful here
    // and would not be meaningful inside the declaration itself.
    disabledServerTools?: readonly ServerTool[]

    // Update callback for the hosted server tool switches.
    onDisabledServerToolsUpdate?: (disabledServerTools: ServerTool[]) => void

    // Explicit Search choice for the selected model when its hosted tools are undeclared.
    onWebSearchUpdate?: (enabled: boolean) => void
    capabilityControls?: ReactNode

    // Which fields to display (data-driven)
    fields: {
        // Capabilities related fields
        capabilities?: Array<
            | "maxTokens"
            | "contextWindow"
            | "contextWindowTiers"
            | "supportsImages"
            | "supportsPromptCache"
            | "supportsTools"
            | "hostedWebSearch"
            | "hostedWebFetch"
            | "supportsBrowserAction"
            | "temperature"
        >
        // Pricing related fields (currency automatically shown first)
        pricing?: Array<"inputPrice" | "outputPrice" | "cacheWritesPrice" | "cacheReadsPrice" | "pricingTiers">
    }

    // Default values (for placeholders)
    defaults?: Partial<ModelInfo>

    // Whether tier arrays can be added, edited, and removed.
    tiersEditable?: boolean

    // Whether pricing tiers are an explicit provider override, including an empty list.
    pricingTiersEnabled?: boolean

    // Optional provider-selected context window projection and update handler.
    contextWindowValue?: number
    onContextWindowUpdate?: (value: number) => void
}

/**
 * Reusable Model Configuration component for provider settings.
 * Displays a collapsible section with model capabilities and pricing.
 * Capability and pricing edits use provider overrides; undeclared Search choices are model-scoped.
 */
export const ModelConfiguration = ({
    apiFormat,
    capabilities: capabilityOverrides,
    pricing: pricingOverrides,
    onCapabilitiesUpdate,
    onPricingUpdate,
    onPricingReset,
    fixedPricingShape,
    peakOffPeakLabels,
    disabledServerTools,
    onDisabledServerToolsUpdate,
    onWebSearchUpdate,
    capabilityControls,
    fields,
    defaults,
    tiersEditable = false,
    contextWindowValue: selectedContextWindowValue,
    onContextWindowUpdate,
}: ModelConfigurationProps) => {
    const { t } = useUiTranslation()
    const fieldId = useId()
    const temperatureId = `${fieldId}-temperature`
    const contextWindowId = `${fieldId}-context-window`
    const maxTokensId = `${fieldId}-max-tokens`
    const [draftChecks, setDraftChecks] = useState<Partial<Record<CapabilityCheckField, boolean>>>({})
    // Only the setter is used: the effect below reconciles against its own updater.
    const [, setPendingChecks] = useState<Partial<Record<CapabilityCheckField, boolean>>>({})
    // Show registry defaults until the user edits them; edits persist as provider overrides.
    const [draftContextTiers, setDraftContextTiers] = useState(
        capabilityOverrides?.contextWindowTiers ?? defaults?.capabilities?.contextWindowTiers ?? [],
    )
    // Extract current values from provider overrides
    const capabilities: ModelCapabilities = capabilityOverrides ?? ({} as ModelCapabilities)
    const temperature = capabilities.temperature
    const defaultBrowser = supportsBrowserUse({ capabilities: defaults?.capabilities })
    const nativeTools = nativeToolSupport(
        capabilities.supportsTools ?? defaults?.capabilities?.supportsTools,
        apiFormat ?? defaults?.apiFormats?.[0],
    )

    useEffect(() => {
        setPendingChecks((pending) => {
            const nextPending = { ...pending }
            const nextDraft = { ...draftChecks }
            let changed = false
            for (const field of [
                "supportsImages",
                "supportsPromptCache",
                "supportsTools",
                "hostedWebSearchEnabled",
                "hostedWebFetchEnabled",
                "supportsBrowserAction",
            ] as const) {
                const expected = pending[field]
                const persisted = (() => {
                    switch (field) {
                        case "supportsImages":
                            return capabilities.supportsImages ?? defaults?.capabilities?.supportsImages ?? false
                        case "supportsPromptCache":
                            return capabilities.supportsPromptCache ?? defaults?.capabilities?.supportsPromptCache ?? true
                        case "supportsTools":
                            return nativeTools ?? false
                        case "hostedWebSearchEnabled":
                        case "hostedWebFetchEnabled":
                            return (
                                declaredServerTools(defaults?.capabilities).includes(HOSTED_TOOL_BY_CHECK[field]) &&
                                isServerToolEnabled(HOSTED_TOOL_BY_CHECK[field], disabledServerTools)
                            )
                        case "supportsBrowserAction":
                            return capabilities.supportsBrowserAction ?? capabilities.supportsImages ?? defaultBrowser
                    }
                })()
                if (expected !== undefined && persisted === expected) {
                    delete nextPending[field]
                    delete nextDraft[field]
                    changed = true
                }
            }
            if (changed) {
                setDraftChecks(nextDraft)
            }
            return changed ? nextPending : pending
        })
    }, [
        capabilities.supportsImages,
        capabilities.supportsPromptCache,
        nativeTools,
        capabilities.supportsBrowserAction,
        disabledServerTools,
        defaults?.capabilities?.tools,
        defaults?.capabilities?.supportsPromptCache,
        defaults?.capabilities?.supportsImages,
        defaultBrowser,
        draftChecks,
    ])

    useEffect(() => {
        setDraftContextTiers(capabilityOverrides?.contextWindowTiers ?? defaults?.capabilities?.contextWindowTiers ?? [])
    }, [capabilityOverrides?.contextWindowTiers, defaults?.capabilities?.contextWindowTiers])

    // Update capability field
    const updateCapability = (field: keyof ModelCapabilities, value: ModelCapabilities[keyof ModelCapabilities]) => {
        onCapabilitiesUpdate({ [field]: value } as Partial<ModelCapabilities>)
    }

    /** Optimistically update a capability checkbox until its persisted echo arrives. */
    const updateCheck = (
        field: "supportsImages" | "supportsPromptCache" | "supportsTools" | "supportsBrowserAction",
        value: boolean,
    ) => {
        setDraftChecks((draft) => ({ ...draft, [field]: value }))
        setPendingChecks((pending) => ({ ...pending, [field]: value }))
        updateCapability(field, value)
    }

    /**
     * Declared tools use the profile's disable list; an undeclared Search choice
     * also records explicit model-scoped intent through the provider callback.
     * Neither path changes the catalog declaration.
     */
    const updateHostedToolCheck = (field: HostedToolCheckField, value: boolean) => {
        setDraftChecks((draft) => ({ ...draft, [field]: value }))
        setPendingChecks((pending) => ({ ...pending, [field]: value }))
        if (field === "hostedWebSearchEnabled" && onWebSearchUpdate) {
            onWebSearchUpdate(value)
        } else {
            onDisabledServerToolsUpdate?.(withServerToolSwitch(disabledServerTools, HOSTED_TOOL_BY_CHECK[field], value))
        }
    }

    /** Persist context tier changes while keeping the editor responsive before profile echo. */
    const updateContextTiers = (tiers: ModelCapabilities["contextWindowTiers"]) => {
        const nextTiers = tiers ?? []
        setDraftContextTiers(nextTiers)
        updateCapability("contextWindowTiers", nextTiers)
    }

    // Update temperature
    const updateTemperature = (value: number) => {
        onCapabilitiesUpdate({ temperature: value })
    }

    // Parse price value
    const parsePrice = (value: string, defaultValue = 0): number => {
        const parsed = Number.parseFloat(value)
        return Number.isNaN(parsed) ? defaultValue : parsed
    }

    const capabilityFields = fields.capabilities ?? []
    const pricingFields = fields.pricing ?? []
    const supportsImages =
        draftChecks.supportsImages ?? capabilities.supportsImages ?? defaults?.capabilities?.supportsImages ?? false
    const supportsPromptCache =
        draftChecks.supportsPromptCache ?? capabilities.supportsPromptCache ?? defaults?.capabilities?.supportsPromptCache ?? true
    const supportsTools = draftChecks.supportsTools ?? nativeTools ?? false
    const modelServerTools = declaredServerTools(defaults?.capabilities)
    const modelDeclaresHostedWebSearch = modelServerTools.includes(ServerTool.WEB_SEARCH)
    const hostedWebSearchEnabled =
        draftChecks.hostedWebSearchEnabled ??
        (modelDeclaresHostedWebSearch && isServerToolEnabled(ServerTool.WEB_SEARCH, disabledServerTools))
    const modelDeclaresHostedWebFetch = modelServerTools.includes(ServerTool.WEB_FETCH)
    const hostedWebFetchEnabled =
        draftChecks.hostedWebFetchEnabled ?? isServerToolEnabled(ServerTool.WEB_FETCH, disabledServerTools)
    const supportsBrowserAction =
        draftChecks.supportsBrowserAction ?? capabilities.supportsBrowserAction ?? capabilities.supportsImages ?? defaultBrowser
    const hasOptionsFields =
        capabilityFields.includes("supportsImages") ||
        capabilityFields.includes("supportsPromptCache") ||
        capabilityFields.includes("supportsTools") ||
        capabilityFields.includes("hostedWebSearch") ||
        capabilityFields.includes("hostedWebFetch") ||
        capabilityFields.includes("supportsBrowserAction") ||
        capabilityFields.includes("temperature")
    const hasCapabilityFields =
        capabilityFields.includes("contextWindow") ||
        capabilityFields.includes("maxTokens") ||
        capabilityFields.includes("contextWindowTiers")
    const hasPricingFields = pricingFields.length > 0
    const hasCachePricingFields =
        supportsPromptCache && (pricingFields.includes("cacheWritesPrice") || pricingFields.includes("cacheReadsPrice"))
    const defaultContextWindow = defaults?.capabilities?.contextWindow ?? BUILT_IN_CONTEXT_WINDOW
    const defaultMaxTokens = defaults?.capabilities?.maxTokens ?? BUILT_IN_MAX_TOKENS
    // A limit may only be shown as a value when somebody actually declared it:
    // the profile selection, the profile override, or the registry catalog. The
    // built-in fallback stays out of the value chain because a real model whose
    // limit is unpublished would otherwise read 128k, look exactly like a
    // published 128k window, and make compaction trust a number nobody stated.
    // The built-in size is offered in the placeholder only.
    const declaredContextWindow =
        selectedContextWindowValue ?? capabilities.contextWindow ?? defaults?.capabilities?.contextWindow
    const declaredMaxTokens = capabilities.maxTokens ?? defaults?.capabilities?.maxTokens
    const contextWindowValue = declaredContextWindow === undefined ? "" : String(declaredContextWindow)
    const maxTokensValue = declaredMaxTokens === undefined ? "" : String(declaredMaxTokens)
    const contextTiers = draftContextTiers

    const capabilitySections = (
        <>
            {hasOptionsFields ? (
                <ProfileSection>
                    <ProfileSectionTitle className="text-xs uppercase tracking-wide text-description">
                        {t("settings.ui.options")}
                    </ProfileSectionTitle>
                    <div className="flex flex-col gap-1.5 text-sm">
                        {capabilityFields.includes("supportsImages") ? (
                            <VSCodeCheckbox
                                checked={supportsImages}
                                onChange={(e: Event | React.FormEvent<HTMLElement>) =>
                                    updateCheck("supportsImages", (e.target as HTMLInputElement | null)?.checked === true)
                                }>
                                {t("settings.ui.supportsImages")}
                            </VSCodeCheckbox>
                        ) : null}
                        {capabilityFields.includes("hostedWebSearch") ? (
                            <VSCodeCheckbox
                                checked={hostedWebSearchEnabled}
                                disabled={!modelDeclaresHostedWebSearch && !onWebSearchUpdate}
                                onChange={(e: Event | React.FormEvent<HTMLElement>) =>
                                    updateHostedToolCheck(
                                        "hostedWebSearchEnabled",
                                        (e.target as HTMLInputElement | null)?.checked === true,
                                    )
                                }>
                                {onWebSearchUpdate
                                    ? t("settings.ui.tryHostedSearch")
                                    : modelDeclaresHostedWebSearch
                                      ? t("settings.ui.hostedSearch")
                                      : t("settings.ui.noHostedSearch")}
                            </VSCodeCheckbox>
                        ) : null}
                        {capabilityFields.includes("hostedWebFetch") ? (
                            <VSCodeCheckbox
                                checked={modelDeclaresHostedWebFetch && hostedWebFetchEnabled}
                                disabled={!modelDeclaresHostedWebFetch}
                                onChange={(e: Event | React.FormEvent<HTMLElement>) =>
                                    updateHostedToolCheck(
                                        "hostedWebFetchEnabled",
                                        (e.target as HTMLInputElement | null)?.checked === true,
                                    )
                                }>
                                {modelDeclaresHostedWebFetch ? t("settings.ui.hostedFetch") : t("settings.ui.noHostedFetch")}
                            </VSCodeCheckbox>
                        ) : null}
                        {capabilityFields.includes("supportsBrowserAction") ? (
                            <VSCodeCheckbox
                                checked={supportsBrowserAction}
                                onChange={(e: Event | React.FormEvent<HTMLElement>) =>
                                    updateCheck("supportsBrowserAction", (e.target as HTMLInputElement | null)?.checked === true)
                                }>
                                {t("settings.ui.supportsBrowser")}
                            </VSCodeCheckbox>
                        ) : null}
                        {capabilityFields.includes("supportsPromptCache") ? (
                            <VSCodeCheckbox
                                checked={supportsPromptCache}
                                onChange={(e: Event | React.FormEvent<HTMLElement>) =>
                                    updateCheck("supportsPromptCache", (e.target as HTMLInputElement | null)?.checked === true)
                                }>
                                {t("settings.ui.supportsCache")}
                            </VSCodeCheckbox>
                        ) : null}
                        {capabilityFields.includes("supportsTools") ? (
                            <VSCodeCheckbox
                                checked={supportsTools}
                                onChange={(e: Event | React.FormEvent<HTMLElement>) =>
                                    updateCheck("supportsTools", (e.target as HTMLInputElement | null)?.checked === true)
                                }>
                                {t("settings.ui.supportsTools")}
                            </VSCodeCheckbox>
                        ) : null}
                    </div>
                    {capabilityFields.includes("temperature") ? (
                        <ProfileField htmlFor={temperatureId} label={t("settings.ui.temperature")}>
                            <DebouncedTextField
                                ariaLabel={t("settings.ui.temperature")}
                                className={fieldControlClass}
                                id={temperatureId}
                                initialValue={temperature != null ? String(temperature) : ""}
                                onChange={(value) => updateTemperature(parsePrice(value, 0))}
                                placeholder={
                                    defaults?.capabilities?.temperature != null
                                        ? String(defaults.capabilities.temperature)
                                        : defaults?.temperature != null
                                          ? String(defaults.temperature)
                                          : ""
                                }
                            />
                        </ProfileField>
                    ) : null}
                </ProfileSection>
            ) : null}

            {hasCapabilityFields ? (
                <ProfileSection>
                    <ProfileSectionTitle className="text-xs uppercase tracking-wide text-description">
                        {t("settings.ui.capabilities")}
                    </ProfileSectionTitle>
                    <ProfileInlineGrid>
                        {capabilityFields.includes("contextWindow") ? (
                            <ProfileField htmlFor={contextWindowId} label={t("settings.ui.contextWindow")}>
                                <DebouncedTextField
                                    ariaLabel={t("settings.ui.contextWindow")}
                                    className={fieldControlClass}
                                    id={contextWindowId}
                                    initialValue={contextWindowValue}
                                    onChange={(value) =>
                                        onContextWindowUpdate
                                            ? onContextWindowUpdate(Number(value) || 0)
                                            : updateCapability("contextWindow", Number(value) || 0)
                                    }
                                    placeholder={t("settings.ui.unknownExample", {
                                        value: defaultContextWindow.toLocaleString(),
                                    })}
                                />
                            </ProfileField>
                        ) : null}
                        {capabilityFields.includes("maxTokens") ? (
                            <ProfileField htmlFor={maxTokensId} label={t("settings.ui.maxTokens")}>
                                <DebouncedTextField
                                    ariaLabel={t("settings.ui.maxTokens")}
                                    className={fieldControlClass}
                                    id={maxTokensId}
                                    initialValue={maxTokensValue}
                                    onChange={(value) => updateCapability("maxTokens", Number(value) || 0)}
                                    placeholder={t("settings.ui.unknownExample", { value: defaultMaxTokens.toLocaleString() })}
                                />
                            </ProfileField>
                        ) : null}
                    </ProfileInlineGrid>
                    {capabilityFields.includes("contextWindowTiers") ? (
                        <ContextTierEditor editable={tiersEditable} onChange={updateContextTiers} tiers={contextTiers} />
                    ) : null}
                </ProfileSection>
            ) : null}
        </>
    )

    return (
        <>
            {hasOptionsFields || hasCapabilityFields || capabilityControls ? (
                <ProfileDisclosure title={t("settings.ui.modelConfiguration")}>
                    {capabilitySections}
                    {capabilityControls}
                </ProfileDisclosure>
            ) : null}
            {hasPricingFields ? (
                <ProfileDisclosure title={t("settings.ui.pricingConfiguration")}>
                    <PricingEditor
                        defaults={defaults?.pricing}
                        fixedShape={fixedPricingShape}
                        key={defaults?.id}
                        onChange={onPricingUpdate}
                        onReset={onPricingReset}
                        peakOffPeakLabels={peakOffPeakLabels}
                        pricing={pricingOverrides}
                        showCachePrices={hasCachePricingFields}
                        tiersEditable={tiersEditable}
                    />
                </ProfileDisclosure>
            ) : null}
        </>
    )
}

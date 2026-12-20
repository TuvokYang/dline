import { geminiModels, ModelInfo } from "@shared/api"
import type { ApiFormat } from "@shared/proto/dline/models/metadata"
import { nativeToolSupport } from "@shared/providers/api-format"
import { CheckIcon, MinusIcon } from "lucide-react"
import { useId } from "react"
import styled from "styled-components"
import { LocalizedDropdown, LocalizedOption } from "@/components/common/LocalizedDropdown"
import type { UiTranslator } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ModelDescriptionMarkdown } from "../ModelDescriptionMarkdown"
import { ProfileField } from "../profile-ui"
import { supportsBrowserUse, supportsImages, supportsPromptCache } from "../utils/pricingUtils"
import { PricingEditor } from "./PricingEditor"

// ========== Styled Components ==========

const InfoRow = styled.div`
	display: flex;
	column-gap: 16px;
	row-gap: 4px;
	font-size: calc(var(--vscode-font-size) * 0.85);
	color: var(--vscode-foreground);
	margin-top: 8px;
	flex-wrap: wrap;
`

const InfoItem = styled.span`
	white-space: nowrap;
`

const InfoLabel = styled.span`
	color: var(--vscode-descriptionForeground);
`

const InfoValue = styled.span`
	font-weight: 500;
`

const AdvancedSection = styled.div`
	font-size: calc(var(--vscode-font-size) * 0.85);
	color: var(--vscode-descriptionForeground);
`

const AdvancedRow = styled.div`
	display: flex;
	justify-content: space-between;
	padding: 4px 0;
`

const AdvancedLabel = styled.span``

const AdvancedValue = styled.span`
	display: inline-flex;
	align-items: center;
	gap: 4px;
	color: var(--vscode-foreground);
`

const SupportedIcon = styled(CheckIcon)`
	width: 14px;
	height: 14px;
	color: var(--vscode-charts-green, var(--vscode-testing-iconPassed, var(--vscode-foreground)));
`

const UnsupportedIcon = styled(MinusIcon)`
	width: 14px;
	height: 14px;
	color: var(--vscode-descriptionForeground);
`

/**
 * One capability row: an icon carries the state, the text names it.
 *
 * `undefined` is the third state: nobody declared the capability. Rendering it
 * as "No" would turn an absent declaration into a claim the seller never made.
 */
function CapabilityValue({ supported }: { supported: boolean | undefined }) {
    const { t } = useUiTranslation()
    if (supported === undefined) {
        return <AdvancedValue>{t("settings.ui.unknown")}</AdvancedValue>
    }
    return (
        <AdvancedValue>
            {supported ? <SupportedIcon aria-hidden="true" /> : <UnsupportedIcon aria-hidden="true" />}
            {supported ? t("settings.ui.yes") : t("settings.ui.no")}
        </AdvancedValue>
    )
}

// ========== Helper Functions ==========

/** Format a declared context capacity, independently from pricing usage bands. */
const formatCompactContext = (contextWindow: number | undefined, t: UiTranslator): string => {
    if (!contextWindow) {
        return t("settings.ui.notAvailable")
    }
    if (contextWindow >= 1_000_000) {
        return `${(contextWindow / 1_000_000).toFixed(contextWindow % 1_000_000 === 0 ? 0 : 1)}M`
    }
    return `${Math.round(contextWindow / 1000)}K`
}

// ========== Props ==========

interface ModelInfoViewProps {
    apiFormat?: ApiFormat
    selectedModelId: string
    modelInfo: ModelInfo
    isPopup?: boolean
    peakOffPeakLabels?: boolean
    // Provider routing props (optional - only shown for Cline provider)
    providerSorting?: string
    onProviderSortingChange?: (value: string) => void
    showProviderRouting?: boolean
}

// ========== Component ==========

export const ModelInfoView = ({
    apiFormat,
    selectedModelId,
    modelInfo,
    isPopup,
    peakOffPeakLabels,
    providerSorting,
    onProviderSortingChange,
    showProviderRouting,
}: ModelInfoViewProps) => {
    const { t } = useUiTranslation()
    const providerRoutingId = useId()
    const routingOptions = [
        { value: "", label: t("settings.ui.default") },
        { value: "price", label: t("settings.ui.price") },
        { value: "throughput", label: t("settings.ui.throughput") },
        { value: "latency", label: t("settings.ui.latency") },
    ]
    const isGemini = Object.keys(geminiModels).includes(selectedModelId)
    const contextTiers = modelInfo.capabilities?.contextWindowTiers ?? []

    // Capability checks
    const hasImages = supportsImages(modelInfo)
    const hasBrowser = supportsBrowserUse(modelInfo)
    // `undefined` when the model never declared caching; Gemini hides the row
    // entirely because this build carries no cache path for it.
    const hasCaching = isGemini ? false : supportsPromptCache(modelInfo)
    const hasNativeTools = nativeToolSupport(modelInfo.capabilities?.supportsTools, apiFormat ?? modelInfo.apiFormats?.[0])
    const hasReasoning =
        modelInfo.capabilities?.supportsReasoning !== false &&
        (modelInfo.capabilities?.supportsReasoning === true || modelInfo.capabilities?.thinking?.supported === true)

    return (
        <div className="min-w-0">
            {/* Description */}
            {modelInfo.description && (
                <ModelDescriptionMarkdown isPopup={isPopup} key="description" markdown={modelInfo.description} />
            )}

            {/* Compact Info Row: Context, Input, Output */}
            <InfoRow>
                {modelInfo.capabilities?.contextWindow !== undefined && modelInfo.capabilities?.contextWindow > 0 && (
                    <InfoItem>
                        <InfoLabel>{t("settings.ui.contextLabel")}</InfoLabel>
                        <InfoValue>{formatCompactContext(modelInfo.capabilities?.contextWindow, t)}</InfoValue>
                    </InfoItem>
                )}
                {modelInfo.capabilities?.maxTokens !== undefined && modelInfo.capabilities.maxTokens > 0 && (
                    <InfoItem>
                        <InfoLabel>{t("settings.ui.maxOutputLabel")}</InfoLabel>
                        <InfoValue>{formatCompactContext(modelInfo.capabilities.maxTokens, t)}</InfoValue>
                    </InfoItem>
                )}
            </InfoRow>

            {/* Capabilities, tiers and routing stay visible; hiding them behind a
			    disclosure made the model's actual limits easy to miss. */}
            <AdvancedSection>
                <AdvancedRow>
                    <AdvancedLabel>{t("settings.ui.images")}</AdvancedLabel>
                    <CapabilityValue supported={hasImages} />
                </AdvancedRow>
                <AdvancedRow>
                    <AdvancedLabel>{t("settings.ui.browser")}</AdvancedLabel>
                    <CapabilityValue supported={hasBrowser} />
                </AdvancedRow>
                <AdvancedRow>
                    <AdvancedLabel>{t("settings.ui.nativeTools")}</AdvancedLabel>
                    <CapabilityValue supported={hasNativeTools} />
                </AdvancedRow>
                <AdvancedRow>
                    <AdvancedLabel>{t("settings.ui.reasoning")}</AdvancedLabel>
                    <CapabilityValue supported={hasReasoning} />
                </AdvancedRow>
                {!isGemini && (
                    <AdvancedRow>
                        <AdvancedLabel>{t("settings.ui.promptCache")}</AdvancedLabel>
                        <CapabilityValue supported={hasCaching} />
                    </AdvancedRow>
                )}

                {contextTiers.length > 0 && (
                    <div style={{ marginTop: 8 }}>
                        <div style={{ fontWeight: 500, marginBottom: 4 }}>{t("settings.ui.contextTiersLabel")}</div>
                        {contextTiers.map((tier) => (
                            <AdvancedRow key={tier.id}>
                                <AdvancedLabel>{tier.label || tier.id}</AdvancedLabel>
                                <AdvancedValue>{formatCompactContext(tier.contextWindow, t)}</AdvancedValue>
                            </AdvancedRow>
                        ))}
                    </div>
                )}

                {/* Provider Routing */}
                {showProviderRouting && onProviderSortingChange ? (
                    <ProfileField
                        description={
                            <>
                                {!providerSorting && t("settings.ui.routingDefaultHelp")}
                                {providerSorting === "price" && t("settings.ui.routingPriceHelp")}
                                {providerSorting === "throughput" && t("settings.ui.routingThroughputHelp")}
                                {providerSorting === "latency" && t("settings.ui.routingLatencyHelp")}
                            </>
                        }
                        htmlFor={providerRoutingId}
                        label={t("settings.ui.providerRouting")}>
                        <LocalizedDropdown
                            aria-label={t("settings.ui.providerRouting")}
                            className="min-h-7 w-full"
                            id={providerRoutingId}
                            onChange={(e: any) => onProviderSortingChange(e.target.value)}
                            selectedLabel={routingOptions.find((option) => option.value === (providerSorting || ""))?.label}
                            value={providerSorting || ""}>
                            {routingOptions.map((option) => (
                                <LocalizedOption key={option.value} label={option.label} value={option.value} />
                            ))}
                        </LocalizedDropdown>
                    </ProfileField>
                ) : null}
            </AdvancedSection>
            <section
                aria-label={t("settings.ui.pricing")}
                className="mt-[var(--profile-group-gap,12px)] border-t border-editor-widget-border/60 pt-[var(--profile-field-gap,8px)]">
                <PricingEditor
                    peakOffPeakLabels={peakOffPeakLabels}
                    pricing={modelInfo.pricing}
                    readOnly={true}
                    showCachePrices={modelInfo.capabilities?.supportsPromptCache === true}
                />
            </section>
        </div>
    )
}

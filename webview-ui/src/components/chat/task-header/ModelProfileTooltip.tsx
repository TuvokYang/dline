import { ProfileCapabilityIcons } from "@components/settings/providers/ProfileCapabilityIcons"
import type { ModelInfo } from "@shared/proto/dline/models"
import type { ApiProfile } from "@shared/proto/dline/profile"
import type { UiTranslator } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { getCurrencySymbol } from "@/utils/currency"
import { thinkingEffortLabel } from "../input/runtime-presentation"

/**
 * Compact token capacity for display: `128_000` becomes `128k` and `1_050_000`
 * becomes `1.05M`.
 *
 * Only the presentation is rounded; the declared metadata value stays untouched.
 * A sub-million capacity never collapses into a bare `1M`, so 131,072 keeps
 * reading as a 131-series number instead of claiming a million-token window.
 */
export function formatCompactTokens(tokens: number | undefined): string | undefined {
    if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return undefined
    if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(2))}M`
    if (tokens >= 1_000) {
        const thousands = Number((tokens / 1_000).toFixed(1))
        return thousands >= 1_000 ? "1M" : `${thousands}k`
    }
    return String(tokens)
}

/** Identity and declared limits one Profile tooltip may report. */
export interface ModelProfileFacts {
    readonly title: string
    readonly modelId?: string
    readonly provider?: string
    /** Compact context capacity; absent when the model never declared one. */
    readonly context?: string
    /** Flat price line; absent when the model declares no flat pricing. */
    readonly prices?: string
    readonly capabilities?: ModelInfo["capabilities"]
}

function resolveFlatPrices(modelInfo: ModelInfo | undefined, t: UiTranslator): string | undefined {
    const flat = modelInfo?.pricing?.strategy?.flat
    if (!flat) return undefined
    const prices = flat.prices
    const currency = modelInfo?.pricing?.currency
    const symbol = currency?.trim() ? getCurrencySymbol(currency) : ""
    const input = prices?.inputPrice === undefined ? "—" : `${symbol}${prices.inputPrice}`
    const output = prices?.outputPrice === undefined ? "—" : `${symbol}${prices.outputPrice}`
    return t("chatInput.profile.prices", { input, output })
}

/**
 * Resolve the facts a tooltip may show for one Profile.
 *
 * The caller passes the *effective* metadata for the selected model, resolved
 * through `resolveProfileModelInfo`. That resolver is where the precedence
 * between a Profile's inline `modelInfo`, a provider-owned override
 * (`openai.capabilities`, `anthropic.pricing`, …) and the provider catalog is
 * decided, and the request handler reads the same result. Reading
 * `profile.modelInfo` alone would report "unknown" for every Profile whose real
 * limits live in its provider configuration, so this surface must not re-derive
 * the merge.
 *
 * A field the metadata never declared stays absent so callers render an
 * explicit unknown instead of a fabricated default, and the Profile display
 * name is never presented as the model ID.
 */
export function resolveModelProfileFacts(
    profile: Pick<ApiProfile, "modelId" | "provider"> | undefined,
    effectiveModelInfo: ModelInfo | undefined,
    title: string,
    t: UiTranslator,
): ModelProfileFacts {
    return {
        title,
        // The effective metadata carries the identity the request will use, which
        // is the Profile's own selection whenever it declares one.
        modelId: profile?.modelId?.trim() || effectiveModelInfo?.id?.trim() || undefined,
        provider: profile?.provider?.trim() || undefined,
        context: formatCompactTokens(effectiveModelInfo?.capabilities?.contextWindow),
        prices: resolveFlatPrices(effectiveModelInfo, t),
        capabilities: effectiveModelInfo?.capabilities,
    }
}

/**
 * One line per fact for a row's native `title`, which cannot host structured
 * content. It reports the same facts as the rich surface.
 */
export function modelProfileFactsText(facts: ModelProfileFacts, t: UiTranslator): string {
    const unknown = t("chatInput.profile.tooltip.unknown")
    const lines = [
        facts.title,
        `${t("chatInput.profile.tooltip.modelId")}: ${facts.modelId ?? unknown}`,
        `${t("chatInput.profile.tooltip.provider")}: ${facts.provider ?? unknown}`,
        `${t("chatInput.profile.tooltip.context")}: ${facts.context ?? unknown}`,
    ]
    if (facts.prices) lines.push(facts.prices)
    const capabilities = facts.capabilities
    if (capabilities?.supportsReasoning) {
        const levels =
            capabilities.thinking?.effortLevels?.map((effort) => thinkingEffortLabel(effort, t)).join(", ") ||
            t("chatInput.common.yes")
        lines.push(t("chatInput.profile.reasoning", { levels }))
    }
    if (capabilities?.supportsImages) lines.push(t("chatInput.profile.images"))
    if (capabilities?.supportsPromptCache) lines.push(t("chatInput.profile.cache"))
    return lines.join("\n")
}

/**
 * Rich Profile tooltip for the model switcher.
 *
 * Labels sit in a leading column and values in a wrapping second column, so a
 * long model ID reads in full without hiding its field name while the surface
 * stays inside a narrow sidebar instead of pushing content out of the viewport.
 */
export function ModelProfileTooltip({ facts }: { facts: ModelProfileFacts }) {
    const { t } = useUiTranslation()
    const unknown = t("chatInput.profile.tooltip.unknown")

    return (
        <div className="flex min-w-0 flex-col gap-1">
            {facts.title && <div className="break-words font-medium text-foreground">{facts.title}</div>}
            <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] items-baseline gap-x-2.5 gap-y-0.5">
                <dt className="text-description">{t("chatInput.profile.tooltip.modelId")}</dt>
                <dd className="m-0 min-w-0 break-all font-mono">{facts.modelId ?? unknown}</dd>
                <dt className="text-description">{t("chatInput.profile.tooltip.provider")}</dt>
                <dd className="m-0 min-w-0 break-words">{facts.provider ?? unknown}</dd>
                <dt className="text-description">{t("chatInput.profile.tooltip.context")}</dt>
                <dd className="m-0 min-w-0">{facts.context ?? unknown}</dd>
            </dl>
            {facts.prices && <div className="break-words text-description">{facts.prices}</div>}
            <ProfileCapabilityIcons capabilities={facts.capabilities} className="items-start" showLabels />
        </div>
    )
}

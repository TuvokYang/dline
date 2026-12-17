import type { ApiCostSegment } from "@shared/getApiMetrics"
import { ChartNoAxesCombinedIcon } from "lucide-react"
import { useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { formatCurrencyAmount } from "@/utils/currency"
import { formatTokenMetric } from "../util"
import { TaskRateMetricsDialog } from "./TaskRateMetricsDialog"

/**
 * Pick the amount the capsule shows.
 *
 * A task's cost is recorded per billing currency, and the newest segment is the one worth showing.
 * A subscription reports its amount without a currency, so that segment cannot be labelled; the
 * newest segment that does carry a currency is shown instead, which keeps the last priced run on
 * screen rather than replacing it with a bare number.
 */
function resolveDisplayedCost(
    segments: ApiCostSegment[] | undefined,
    totalCost: number,
    currency: string | undefined,
): { totalCost: number; currency: string | undefined } {
    if (segments) {
        for (let index = segments.length - 1; index >= 0; index -= 1) {
            const segment = segments[index]
            if (segment.currency && Number.isFinite(segment.totalCost) && segment.totalCost > 0) {
                return { totalCost: segment.totalCost, currency: segment.currency }
            }
        }
    }
    return { totalCost, currency }
}

interface TaskRateMetricsProps {
    taskId?: string
    taskInstanceId?: string
    requestsPerMinute: number
    tokensPerMinute: number
    totalInputTokens: number
    tokensOut: number
    cacheReads?: number
    cacheWrites?: number
    cacheHitRate?: number
    totalCost: number
    currency?: string
    /** Per-currency cost runs, newest last. The capsule shows the newest labelled one. */
    costSegments?: ApiCostSegment[]
    isCostAvailable: boolean
}

/** Display the unified task metrics capsule and open its history view. */
export function TaskRateMetrics({
    cacheHitRate,
    cacheReads,
    cacheWrites,
    currency,
    isCostAvailable,
    taskId,
    taskInstanceId,
    tokensOut,
    totalCost,
    totalInputTokens,
    costSegments,
    requestsPerMinute,
    tokensPerMinute,
}: TaskRateMetricsProps) {
    const { t } = useUiTranslation()
    const [open, setOpen] = useState(false)
    const hasRateUsage = requestsPerMinute > 0 || tokensPerMinute > 0
    const hasPrimary = totalInputTokens > 0 || tokensOut > 0 || cacheHitRate != null
    const displayedCost = resolveDisplayedCost(costSegments, totalCost, currency)
    const showCost = isCostAvailable && Number.isFinite(displayedCost.totalCost) && displayedCost.totalCost > 0
    const costLabel = showCost ? formatCurrencyAmount(displayedCost.totalCost, displayedCost.currency, 3) : undefined
    const accessibleLabel = [
        t("chatInput.metrics.viewHistory"),
        t("chatInput.metrics.input", { value: totalInputTokens }),
        t("chatInput.metrics.output", { value: tokensOut }),
        `RPM: ${requestsPerMinute}`,
        `TPM: ${tokensPerMinute}`,
        t("chatInput.metrics.cacheRead", { value: cacheReads ?? 0 }),
        t("chatInput.metrics.cacheWrite", { value: cacheWrites ?? 0 }),
        cacheHitRate != null ? t("chatInput.metrics.hit", { value: cacheHitRate.toFixed(1) }) : undefined,
        showCost && costLabel ? t("chatInput.metrics.cost", { cost: costLabel }) : undefined,
    ]
        .filter((value): value is string => value !== undefined)
        .join("; ")

    return (
        <>
            <button
                aria-label={accessibleLabel}
                className="inline-flex max-w-full min-w-0 cursor-pointer items-center gap-x-2 whitespace-nowrap rounded-full border-0 bg-transparent px-2.5 py-0.5 text-xs font-medium tabular-nums text-foreground hover:bg-success hover:text-black focus-visible:outline-1 focus-visible:outline-border -outline-offset-1 @max-[27rem]:order-last @max-[27rem]:mx-auto @max-[220px]:px-1 @max-[220px]:text-[10px] [&_span]:leading-[1.4]"
                data-testid="task-rate-metrics"
                id="price-tag"
                onClick={(event) => {
                    event.stopPropagation()
                    setOpen(true)
                }}
                onKeyDown={(event) => event.stopPropagation()}
                title={accessibleLabel}
                type="button">
                <span className="inline-flex items-center justify-center gap-x-1.5 task-metrics-primary @max-[220px]:gap-x-1">
                    <ChartNoAxesCombinedIcon aria-hidden="true" className="block size-[1.1em] shrink-0" />
                    {totalInputTokens > 0 && (
                        <span data-testid="task-metrics-in">
                            {t("chatInput.metrics.compactInput", { value: formatTokenMetric(totalInputTokens) })}
                        </span>
                    )}
                    {tokensOut > 0 && (
                        <span data-testid="task-metrics-out">
                            {t("chatInput.metrics.compactOutput", { value: formatTokenMetric(tokensOut) })}
                        </span>
                    )}
                    {cacheHitRate != null && (
                        <span data-testid="task-metrics-cache">
                            {t("chatInput.metrics.compactHit", { value: cacheHitRate.toFixed(1) })}
                        </span>
                    )}
                </span>
                {(hasRateUsage || costLabel) && (
                    <span
                        className={`inline-flex flex-wrap items-center gap-x-2 task-metrics-secondary${hasPrimary ? " @max-[36rem]:hidden" : ""}`}
                        data-testid="task-metrics-secondary">
                        {hasRateUsage && (
                            <>
                                <span>RPM:{formatTokenMetric(requestsPerMinute)}</span>
                                <span>TPM:{formatTokenMetric(tokensPerMinute)}</span>
                            </>
                        )}
                        {costLabel && <span>{costLabel}</span>}
                    </span>
                )}
            </button>
            <TaskRateMetricsDialog onOpenChange={setOpen} open={open} taskId={taskId} taskInstanceId={taskInstanceId} />
        </>
    )
}

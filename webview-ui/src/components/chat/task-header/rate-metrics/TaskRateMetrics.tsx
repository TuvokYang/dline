import {
    arrow,
    autoUpdate,
    FloatingArrow,
    FloatingPortal,
    flip,
    offset,
    shift,
    size,
    useClientPoint,
    useDismiss,
    useFloating,
    useFocus,
    useHover,
    useInteractions,
} from "@floating-ui/react"
import type { ApiCostSegment } from "@shared/getApiMetrics"
import { ChartNoAxesCombinedIcon } from "lucide-react"
import { type ReactNode, useRef, useState } from "react"
import { TOOLTIP_OPEN_DELAY_MS } from "@/components/ui/tooltip"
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

/** A pointer follows the metrics beneath it; keyboard focus uses the whole capsule. */
function RateButton({ lines, children, onOpen }: { lines: string[]; children: ReactNode; onOpen: () => void }) {
    const [visible, setVisible] = useState(false)
    const pointer = useRef<SVGSVGElement>(null)
    const { context, refs, floatingStyles, isPositioned } = useFloating({
        open: visible,
        onOpenChange: setVisible,
        placement: "bottom",
        strategy: "fixed",
        whileElementsMounted: autoUpdate,
        middleware: [
            offset(16),
            flip({ padding: 8 }),
            shift({ padding: 8 }),
            size({
                padding: 8,
                apply({ availableHeight, elements }) {
                    elements.floating.style.maxHeight = `${Math.max(0, availableHeight)}px`
                },
            }),
            arrow({ element: pointer, padding: 6 }),
        ],
    })
    const hover = useHover(context, { delay: { open: TOOLTIP_OPEN_DELAY_MS } })
    const focus = useFocus(context)
    const dismiss = useDismiss(context)
    const point = useClientPoint(context)
    const { getReferenceProps, getFloatingProps } = useInteractions([hover, focus, dismiss, point])

    return (
        <>
            <button
                {...getReferenceProps({
                    onClick: (event) => {
                        event.stopPropagation()
                        setVisible(false)
                        onOpen()
                    },
                    onKeyDown: (event) => event.stopPropagation(),
                })}
                aria-label={lines.join("; ")}
                className="inline-flex max-w-full min-w-0 cursor-pointer items-center gap-x-2 whitespace-nowrap rounded-full border-0 bg-transparent px-2.5 py-0.5 text-xs font-medium tabular-nums text-foreground hover:bg-success hover:text-black focus-visible:outline-1 focus-visible:outline-border -outline-offset-1 @max-[27rem]:order-last @max-[27rem]:mx-auto @max-[220px]:px-1 @max-[220px]:text-[10px] [&_span]:leading-[1.4]"
                data-testid="task-rate-metrics"
                id="price-tag"
                ref={refs.setReference}
                type="button">
                {children}
            </button>
            {visible && (
                <FloatingPortal>
                    <div
                        {...getFloatingProps()}
                        className="pointer-events-none z-50 max-w-[calc(100vw-16px)] rounded-xs border border-muted-foreground/30 text-xs text-foreground shadow-md"
                        data-slot="tooltip-content"
                        ref={refs.setFloating}
                        role="tooltip"
                        style={{ ...floatingStyles, visibility: isPositioned ? "visible" : "hidden" }}>
                        <span className="block max-h-[inherit] overflow-hidden p-2 leading-tight whitespace-pre-line tabular-nums wrap-anywhere">
                            {lines.join("\n")}
                        </span>
                        <FloatingArrow context={context} fill="var(--tooltip-surface)" height={6} ref={pointer} width={12} />
                    </div>
                </FloatingPortal>
            )}
        </>
    )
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
    const lines = [
        t("chatInput.metrics.viewHistory"),
        t("chatInput.metrics.input", { value: formatTokenMetric(totalInputTokens, "detail") }),
        t("chatInput.metrics.output", { value: formatTokenMetric(tokensOut, "detail") }),
        `RPM: ${requestsPerMinute}`,
        `TPM: ${formatTokenMetric(tokensPerMinute, "detail")}`,
        t("chatInput.metrics.cacheRead", { value: formatTokenMetric(cacheReads ?? 0, "detail") }),
        t("chatInput.metrics.cacheWrite", { value: formatTokenMetric(cacheWrites ?? 0, "detail") }),
        cacheHitRate != null ? t("chatInput.metrics.hit", { value: cacheHitRate.toFixed(1) }) : undefined,
        showCost && costLabel ? t("chatInput.metrics.cost", { cost: costLabel }) : undefined,
    ].filter((value): value is string => value !== undefined)

    return (
        <>
            <RateButton lines={lines} onOpen={() => setOpen(true)}>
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
            </RateButton>
            <TaskRateMetricsDialog onOpenChange={setOpen} open={open} taskId={taskId} taskInstanceId={taskInstanceId} />
        </>
    )
}

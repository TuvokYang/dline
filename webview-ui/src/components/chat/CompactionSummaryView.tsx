import type { ReactNode } from "react"
import { useId } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ThinkingContent } from "./ThinkingContent"
import { useThinkingScroll } from "./useThinkingScroll"

/**
 * The viewport classes of the reasoning row, reused verbatim.
 *
 * A compaction summary and a reasoning body are the same kind of transient, streamed text, so
 * they read at the same size and scroll the same way. Keeping this string identical to the
 * reasoning viewport is the point: a separate styling would drift on the next change.
 */
const SUMMARY_VIEWPORT_CLASSNAMES =
    "max-h-[150px] overflow-y-auto text-description leading-normal break-words pl-0 [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden [direction:ltr]"

/**
 * The reasoning row's viewport, reused for the collapsed compaction window.
 *
 * `useThinkingScroll` owns the two behaviours the window needs: following the newest lines while
 * streaming (detaching as soon as the reader scrolls up and re-attaching at the bottom) and
 * preserving the reading position on completion, while static completed summaries start at the
 * top. Fade the text itself at scrollable edges so the underlying card surface stays visible.
 *
 * The viewport is a focusable region and never a descendant of a button: a scroll container
 * nested inside a button cannot take wheel input. The disclosure control therefore lives in the
 * card header, exactly as the reasoning row puts its title button beside the viewport.
 */
function SummaryViewport({ children, isStreaming, testId }: { children: ReactNode; isStreaming: boolean; testId: string }) {
    const { t } = useUiTranslation()
    const contentId = useId()
    const { scrollRef, contentRef, onScroll, canScrollUp, canScrollDown } = useThinkingScroll(true, isStreaming)

    const top = canScrollUp ? "transparent, white 1.5rem" : "white"
    const bottom = canScrollDown ? "white calc(100% - 1.5rem), transparent" : "white"

    return (
        <div className="flex min-h-0 w-full min-w-0 flex-col text-left">
            <div
                aria-label={t("chatRows.summary.content")}
                className={SUMMARY_VIEWPORT_CLASSNAMES}
                data-testid={testId}
                id={contentId}
                onScroll={onScroll}
                ref={scrollRef}
                role="region"
                style={{ maskImage: `linear-gradient(to bottom, ${top}, ${bottom})` }}
                tabIndex={0}>
                <div className="ph-no-capture pb-2" ref={contentRef}>
                    {children}
                </div>
            </div>
        </div>
    )
}

/** The collapsed card: the reasoning row's scrollable Markdown window, following while streaming. */
export function CollapsedCompactionSummary({ content, isStreaming = false }: { content: string; isStreaming?: boolean }) {
    return (
        <SummaryViewport isStreaming={isStreaming} testId="compaction-summary-collapsed-window">
            <ThinkingContent content={content} />
        </SummaryViewport>
    )
}

/**
 * The expanded card: rendered Markdown with inline progress snapshots.
 *
 * The caller owns the viewport-bounded scroll region, so this stays a single scroll surface.
 */
export function ExpandedCompactionSummary({ content }: { content: string }) {
    return <ThinkingContent content={content} />
}

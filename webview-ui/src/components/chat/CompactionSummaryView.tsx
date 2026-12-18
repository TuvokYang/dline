import type { ReactNode } from "react"
import { useId } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ThinkingContent } from "./ThinkingContent"
import { useThinkingScroll } from "./useThinkingScroll"

const TASK_PROGRESS_OPEN = "<task_progress>"
const TASK_PROGRESS_CLOSE = "</task_progress>"

/**
 * The viewport classes of the reasoning row, reused verbatim.
 *
 * A compaction summary and a reasoning body are the same kind of transient, streamed text, so
 * they read at the same size and scroll the same way. Keeping this string identical to the
 * reasoning viewport is the point: a separate styling would drift on the next change.
 */
const SUMMARY_VIEWPORT_CLASSNAMES =
    "max-h-[150px] overflow-y-auto text-description leading-normal break-words pl-0 [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden [direction:ltr]"

export interface CompactionSummaryParts {
    /** The prose that Markdown renders. */
    body: string
    /** The trailing protocol block, kept out of Markdown, or `null` when absent. */
    taskProgress: string | null
}

/**
 * Split a trailing `<task_progress>` block off the prose it trails.
 *
 * Compaction promotes a task-progress block into its own protocol field, so an ordinary
 * summary carries none and this returns the content untouched. A legacy or refit payload can
 * still append one, and because that block is closure-delimited it is only lifted out when the
 * last closing tag belongs to the last opening tag.
 */
export function splitTrailingTaskProgress(content: string): CompactionSummaryParts {
    const trimmed = content.trimEnd()
    if (!trimmed.endsWith(TASK_PROGRESS_CLOSE)) return { body: content, taskProgress: null }
    const openIndex = trimmed.lastIndexOf(TASK_PROGRESS_OPEN)
    if (openIndex === -1) return { body: content, taskProgress: null }
    const block = trimmed.slice(openIndex)
    if (block.indexOf(TASK_PROGRESS_CLOSE) !== block.length - TASK_PROGRESS_CLOSE.length) {
        return { body: content, taskProgress: null }
    }
    return { body: trimmed.slice(0, openIndex).trimEnd(), taskProgress: block }
}

/** Shared Markdown summary body with any trailing `<task_progress>` block lifted beside it. */
function CompactionSummaryBody({ content }: { content: string }) {
    const { body, taskProgress } = splitTrailingTaskProgress(content)

    return (
        <>
            <ThinkingContent content={body} />
            {taskProgress !== null && (
                <div
                    className="ph-no-capture mt-2 border-description/30 border-l-2 pl-2 font-mono text-[0.9em] whitespace-pre-wrap break-words"
                    data-testid="compaction-task-progress">
                    {taskProgress}
                </div>
            )}
        </>
    )
}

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
            <CompactionSummaryBody content={content} />
        </SummaryViewport>
    )
}

/**
 * The expanded card: rendered Markdown, with any trailing progress block beside it.
 *
 * The caller owns the viewport-bounded scroll region, so this stays a single scroll surface.
 */
export function ExpandedCompactionSummary({ content }: { content: string }) {
    return <CompactionSummaryBody content={content} />
}

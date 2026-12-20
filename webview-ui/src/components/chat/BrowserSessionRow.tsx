import type { UiMessage } from "@shared/ExtensionMessage"
import { StringRequest } from "@shared/proto/dline/common"
import deepEqual from "fast-deep-equal"
import { ChevronRightIcon, GlobeIcon } from "lucide-react"
import React, { CSSProperties, memo, useEffect, useMemo, useRef, useState } from "react"
import { useSize } from "react-use"
import { BrowserIcon } from "@/components/browser/BrowserIcon"
import { BrowserSettingsMenu } from "@/components/browser/BrowserSettingsMenu"
import { ChatRowContent } from "@/components/chat/ChatRow"
import { CheckpointMarker } from "@/components/chat/chat-view/components/messages/CheckpointMarker"
import type { BrowserSessionEnd } from "@/components/chat/chat-view/utils/chatRowKinds"
import { resolveMessageRowExpanded } from "@/components/chat/chat-view/utils/messageUtils"
import { TOOL_RESPONSE_MAX_HEIGHT } from "@/components/chat/constants"
import { ThinkingRow } from "@/components/chat/ThinkingRow"
import {
    StatusLabel,
    StatusRail,
    statusTone,
    ToolStatusIcon,
    toolDetail,
    toolHeader,
    toolIcon,
    toolRow,
    toolToggle,
} from "@/components/chat/ToolPresentation"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { FileServiceClient } from "@/services/grpc-client"
import { BrowserActionIcon } from "./browser-session/BrowserActionIcon"
import { BrowserSessionToolbar } from "./browser-session/BrowserSessionToolbar"
import {
    browserSessionAnchor,
    browserSessionPhaseLabel,
    describeBrowserAction,
    headCheckpoint,
    projectBrowserSession,
    resolveBrowserSessionPhase,
    summarizeBrowserSession,
} from "./browser-session/browser-session-model"

interface BrowserSessionRowProps {
    messages: UiMessage[]
    /** How the session stopped taking messages; a session the transcript still ends in is open. */
    end?: BrowserSessionEnd
    expandedRows: Record<number, boolean>
    onToggleExpand: (messageTs: number) => void
    lastModifiedMessage?: UiMessage
    isLast: boolean
    onHeightChange: (isTaller: boolean) => void
    onSetQuote: (text: string) => void
}

const chatRowContentContainerStyle: CSSProperties = { padding: "10px 0" }

/** A single, stationary viewport followed by the chronological controls for every browser round. */
const BrowserSessionRow = memo((props: BrowserSessionRowProps) => {
    const {
        messages,
        end = "open",
        isLast,
        onHeightChange,
        lastModifiedMessage,
        onSetQuote,
        expandedRows,
        onToggleExpand,
    } = props
    const { t } = useUiTranslation()
    const { browserSettings } = useExtensionState()
    const prevHeightRef = useRef(0)
    const [consoleLogsExpanded, setConsoleLogsExpanded] = useState(false)
    const projection = useMemo(() => projectBrowserSession(messages), [messages])
    const { initialUrl, steps, pages } = projection
    const phase = resolveBrowserSessionPhase({ end, isLast, projection, messages, lastModifiedMessage })
    const status = phase === "declined" ? "cancelled" : phase
    const isBrowsing = phase === "running"
    const anchor = browserSessionAnchor(messages)
    // The chat list keeps one expansion flag per message, set by the reader's
    // first toggle. A session card starts open, so its anchor's flag records
    // that the reader folded it.
    const canExpand = !projection.hasPendingApproval && steps.length > 0
    const isFolded = !canExpand || resolveMessageRowExpanded(anchor, expandedRows)
    const head = useMemo(() => headCheckpoint(steps), [steps])
    const notices = steps
        .flatMap((step) => step.lead)
        .filter((row) => row.say !== "reasoning" && row.say !== "checkpoint_created")
    const summary = useMemo(() => summarizeBrowserSession(steps, t), [steps, t])
    const stepsId = `browser-session-${anchor?.ts ?? "empty"}-steps`

    // Follow the newest capture unless the reader picked a retained result. Never reuse a removed page by ordinal.
    const [selection, setSelection] = useState<number>()
    const selectedIndex = pages.findIndex((page) => page.resultTs === selection)
    const currentPageIndex = selectedIndex === -1 ? pages.length - 1 : selectedIndex
    const currentPage = pages[currentPageIndex]
    const showPage = (index: number) => setSelection(index === pages.length - 1 ? undefined : pages[index]?.resultTs)
    useEffect(() => {
        if (selection !== undefined && selectedIndex === -1) setSelection(undefined)
    }, [selection, selectedIndex])
    const displayState = currentPage?.state
    const mousePosition = displayState?.mousePosition
    const url = displayState?.url || initialUrl
    const renderNotice = (message: UiMessage) => (
        <div key={message.ts} style={chatRowContentContainerStyle}>
            <ChatRowContent
                isExpanded={expandedRows[message.ts] ?? false}
                isLast={isLast}
                lastModifiedMessage={lastModifiedMessage}
                message={message}
                onSetQuote={onSetQuote}
                onToggleExpand={() => onToggleExpand(message.ts)}
            />
        </div>
    )

    const renderLead = (row: UiMessage) => {
        if (row === head) return null
        if (row.say === "checkpoint_created") return <CheckpointMarker key={row.ts} message={row} />
        if (row.say !== "reasoning") return renderNotice(row)
        return (
            <ThinkingRow
                isExpanded={resolveMessageRowExpanded(row, expandedRows)}
                isStreaming={isBrowsing && row.partial === true}
                isVisible={true}
                key={row.ts}
                onToggle={() => onToggleExpand(row.ts)}
                reasoningContent={row.text}
                showChevron={Boolean(row.text?.trim())}
                showTitle={true}
            />
        )
    }
    const frame = currentPage && displayState && (
        <div
            className="browser-pane card-scroll-inset min-w-0 overflow-auto bg-foreground/5 px-1.5"
            data-testid="browser-session-frame"
            style={{ maxHeight: `var(--frame-limit, ${TOOL_RESPONSE_MAX_HEIGHT})` }}>
            <div className="flex min-w-0 items-center gap-1.5 px-1.5 py-1 text-description">
                <GlobeIcon aria-hidden className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 truncate text-xs" data-testid="browser-session-url" title={url}>
                    {url}
                </span>
                <BrowserSettingsMenu />
            </div>
            {displayState.screenshot && (
                <div
                    className="relative"
                    style={{ aspectRatio: `${browserSettings.viewport.width} / ${browserSettings.viewport.height}` }}>
                    <button
                        className="absolute inset-0 h-full w-full cursor-pointer border-0 bg-transparent p-0"
                        onClick={() =>
                            FileServiceClient.openImage(StringRequest.create({ value: displayState.screenshot })).catch(
                                console.error,
                            )
                        }
                        type="button">
                        <img
                            alt={t("chatRows.browser.screenshot")}
                            className="block h-full w-full object-contain"
                            src={displayState.screenshot}
                        />
                    </button>
                    {mousePosition && (
                        <BrowserCursor
                            style={{
                                pointerEvents: "none",
                                position: "absolute",
                                top: `${(Number.parseInt(mousePosition.split(",")[1], 10) / browserSettings.viewport.height) * 100}%`,
                                left: `${(Number.parseInt(mousePosition.split(",")[0], 10) / browserSettings.viewport.width) * 100}%`,
                            }}
                        />
                    )}
                </div>
            )}
            <button
                aria-expanded={consoleLogsExpanded}
                className="flex items-center gap-1 border-0 bg-transparent px-1.5 py-1 text-xs text-foreground cursor-pointer"
                onClick={() => setConsoleLogsExpanded(!consoleLogsExpanded)}
                type="button">
                <ChevronRightIcon className={cn("size-3.5", consoleLogsExpanded && "rotate-90")} />
                {t("chatRows.browser.consoleLogs")}
            </button>
            {consoleLogsExpanded && (
                <pre
                    className="card-scroll-inset h-32 overflow-auto px-2 text-xs whitespace-pre-wrap wrap-anywhere"
                    key={currentPage.resultTs}>
                    {displayState.consoleLogs || t("chatRows.browser.noNewLogs")}
                </pre>
            )}
            <BrowserSessionToolbar
                currentPageIndex={currentPageIndex}
                onNext={() => showPage(currentPageIndex + 1)}
                onPrevious={() => showPage(currentPageIndex - 1)}
                pageCount={pages.length}
            />
        </div>
    )

    const [browserSessionRow, { height }] = useSize(
        <div className="relative px-4 pt-2.5" data-testid="browser-session">
            {head && (
                <div className="mb-2" data-testid="browser-session-head-checkpoint">
                    <CheckpointMarker message={head} />
                </div>
            )}
            <div
                className={cn(toolRow, "chat-message chat-output-stack overflow-y-auto")}
                data-testid={isFolded ? "browser-session-folded" : undefined}>
                {!isFolded && <StatusRail status={status} testId="browser-session-accent" />}
                <div className={cn(toolHeader, "shrink-0", !isFolded && "bg-foreground/5")}>
                    <button
                        aria-controls={canExpand ? stepsId : undefined}
                        aria-expanded={canExpand ? !isFolded : undefined}
                        className={cn(toolToggle, "flex-col items-stretch gap-0 leading-5 disabled:cursor-default")}
                        data-testid="browser-session-header"
                        disabled={!canExpand}
                        onClick={() => anchor && onToggleExpand(anchor.ts)}
                        type="button">
                        <span className="flex min-h-6 min-w-0 flex-wrap items-center gap-1">
                            <BrowserIcon className={cn(toolIcon, statusTone(status))} />
                            <ToolStatusIcon status={status} />
                            <StatusLabel label={browserSessionPhaseLabel(phase, t)} status={status} />
                            {canExpand && (
                                <ChevronRightIcon
                                    className={cn("size-3.5 shrink-0 text-description", !isFolded && "rotate-90")}
                                />
                            )}
                            {canExpand && summary && (
                                <span className="min-w-0 text-sm text-description wrap-anywhere">{summary}</span>
                            )}
                        </span>
                        {url && (isFolded || !frame) && (
                            <span
                                className="flex min-w-0 items-center gap-1.5 text-sm text-description"
                                data-testid="browser-session-url-line">
                                <GlobeIcon aria-hidden className="size-3.5 shrink-0" />
                                <span className="min-w-0 wrap-anywhere">{url}</span>
                            </span>
                        )}
                    </button>
                </div>
                {!isFolded && frame}
                {!isFolded && (
                    <div
                        className={cn(toolDetail, "browser-pane card-scroll-inset min-h-0 overflow-y-auto pl-5 pr-1.5")}
                        data-testid="browser-session-steps"
                        id={stepsId}>
                        {steps.map(({ key, lead, action, page, pageIndex }) => (
                            <div className="pb-1" data-testid="browser-session-step" key={key}>
                                {lead.map(renderLead)}
                                {action && (
                                    <button
                                        aria-pressed={page ? page === currentPage : undefined}
                                        className="flex w-full min-w-0 items-center gap-2 rounded-sm border-0 bg-transparent py-1 px-0 text-left text-sm text-foreground cursor-pointer disabled:cursor-default aria-pressed:bg-foreground/10"
                                        data-testid="browser-session-step-action"
                                        disabled={!page}
                                        onClick={() => pageIndex !== undefined && showPage(pageIndex)}
                                        type="button">
                                        <BrowserActionIcon action={action.action} />
                                        <span className="min-w-0 wrap-anywhere">{describeBrowserAction(action, t)}</span>
                                        {pageIndex !== undefined && (
                                            <span className="shrink-0 text-description text-xs">
                                                {t("chatRows.browser.page", { page: pageIndex + 1 })}
                                            </span>
                                        )}
                                    </button>
                                )}
                            </div>
                        ))}
                    </div>
                )}
            </div>
            {isFolded && notices.map(renderNotice)}
        </div>,
    )

    // Height change effect
    useEffect(() => {
        const isInitialRender = prevHeightRef.current === 0
        if (isLast && height !== 0 && height !== Number.POSITIVE_INFINITY && height !== prevHeightRef.current) {
            if (!isInitialRender) {
                onHeightChange(height > prevHeightRef.current)
            }
            prevHeightRef.current = height
        }
    }, [height, isLast, onHeightChange])

    return browserSessionRow
}, deepEqual)

const BrowserCursor: React.FC<{ style?: CSSProperties }> = ({ style }) => {
    const { t } = useUiTranslation()
    // (can't use svgs in vsc extensions)
    const cursorBase64 =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABUAAAAYCAYAAAAVibZIAAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAFaADAAQAAAABAAAAGAAAAADwi9a/AAADGElEQVQ4EZ2VbUiTURTH772be/PxZdsz3cZwC4RVaB8SAjMpxQwSWZbQG/TFkN7oW1Df+h6IRV9C+hCpKUSIZUXOfGM5tAKViijFFEyfZ7Ol29S1Pbdzl8Uw9+aBu91zzv3/nt17zt2DEZjBYOAkKrtFMXIghAWM8U2vMN/FctsxGRMpM7NbEEYNMM2CYUSInlJx3OpawO9i+XSNQYkmk2uFb9njzkcfVSr1p/GJiQKMULVaw2WuBv296UKRxWJR6wxGCmM1EAhSNppv33GBH9qI32cPTAtss9lUm6EM3N7R+RbigT+5/CeosFCZKpjEW+iorS1pb30wDUXzQfHqtD/9L3ieZ2ee1OJCmbL8QHnRs+4uj0wmW4QzrpCwvJ8zGg3JqAmhTLynuLiwv8/5KyND8Q3cEkUEDWu15oJE4KRQJt5hs1rcriGNRqP+DK4dyyWXXm/aFQ+cEpSJ8/LyDGPuEZNOmzsOroUSOqzXG/dtBU4ZysTZYKNut91sNo2Cq6cE9enz86s2g9OCMrFSqVC5hgb32u072W3jKMU90Hb1seC0oUwsB+t92bO/rKx0EFGkgFCnjjc1/gVvC8rE0L+4o63t4InjxwbAJQjTe3qD8QrLkXA4DC24fWtuajp06cLFYSBIFKGmXKPRRmAnME9sPt+yLwIWb9WN69fKoTneQz4Dh2mpPNkvfeV0jjecb9wNAkwIEVQq5VJOds4Kb+DXoAsiVquVwI1Dougpij6UyGYx+5cKroeDEFibm5lWRRMbH1+npmYrq6qhwlQHIbajZEf1fElcqGGFpGg9HMuKzpfBjhytCTMgkJ56RX09zy/ysENTBElmjIgJnmNChJqohDVQqpEfwkILE8v/o0GAnV9F1eEvofVQCbiTBEXOIPQh5PGgefDZeAcjrpGZjULBr/m3tZOnz7oEQWRAQZLjWlEU/XEJWySiILgRc5Cz1DkcAyuBFcnpfF0JiXWKpcolQXizhS5hKAqFpr0MVbgbuxJ6+5xX+P4wNpbqPPrugZfbmIbLmgQR3Aw8QSi66hUXulOFbF73GxqjE5BNXWNeAAAAAElFTkSuQmCC"

    return (
        <img
            alt={t("chatRows.browser.cursor")}
            src={cursorBase64}
            style={{
                width: "17px",
                height: "22px",
                ...style,
            }}
        />
    )
}

export default BrowserSessionRow

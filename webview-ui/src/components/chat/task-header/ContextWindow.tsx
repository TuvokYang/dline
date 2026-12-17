import type { ContextWindowIndicatorSnapshot } from "@shared/context-window-indicator"
import { AlertTriangle } from "lucide-react"
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card"
import { Progress } from "@/components/ui/progress"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { formatLargeNumber as formatTokenNumber } from "@/utils/format"
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from "../../common/AlertDialog"
import { Input } from "../../ui/input"
import { ChatUiText } from "../chat-view/components/ChatUiText"
import CompactTaskButton from "./buttons/CompactTaskButton"
import ForceTruncateTaskButton from "./buttons/ForceTruncateTaskButton"
import { createContextWindowIndicatorViewModel } from "./ContextWindowIndicatorViewModel"
import ContextWindowSegmentedProgress from "./ContextWindowSegmentedProgress"
import { ContextWindowSummary } from "./ContextWindowSummary"

// Type definitions
interface ContextWindowInfoProps {
    tokensIn?: number
    tokensOut?: number
    cacheWrites?: number
    cacheReads?: number
    size?: number
}

interface ContextWindowProgressProps extends ContextWindowInfoProps {
    useAutoCondense: boolean
    lastApiReqTotalTokens?: number
    contextWindow?: number
    contextWindowIndicator?: ContextWindowIndicatorSnapshot
    taskId?: string
    compactTaskDisabled?: boolean
    forceTruncateAvailable?: boolean
    onCompactTask?: () => Promise<boolean>
    forceTruncateTaskDisabled?: boolean
    onForceTruncateTask?: () => Promise<boolean>
}

const ContextWindow: React.FC<ContextWindowProgressProps> = ({
    contextWindow = 0,
    lastApiReqTotalTokens = 0,
    tokensIn,
    tokensOut,
    cacheWrites,
    cacheReads,
    contextWindowIndicator,
    taskId,
    compactTaskDisabled,
    forceTruncateAvailable,
    onCompactTask,
    forceTruncateTaskDisabled,
    onForceTruncateTask,
}) => {
    const { t } = useUiTranslation()
    const [isOpened, setIsOpened] = useState(false)
    const [durableExpanded, setDurableExpanded] = useState(false)
    const [compactOpen, setCompactOpen] = useState(false)
    const compactTrigger = useRef<HTMLButtonElement | null>(null)
    const [forceTruncateDialogOpen, setForceTruncateDialogOpen] = useState(false)
    const [forceTruncateConfirmation, setForceTruncateConfirmation] = useState("")
    const progressBarRef = useRef<HTMLDivElement>(null)

    const indicatorViewModel = useMemo(
        () => (contextWindowIndicator ? createContextWindowIndicatorViewModel(contextWindowIndicator, {}, t) : undefined),
        [contextWindowIndicator, t],
    )
    const tokenData = useMemo(() => {
        const max = indicatorViewModel?.contextWindow ?? contextWindow
        if (!max) return null
        const used = indicatorViewModel?.totalTokens ?? lastApiReqTotalTokens
        return {
            percentage: indicatorViewModel?.percentage ?? (used / max) * 100,
            max,
            used,
        }
    }, [contextWindow, indicatorViewModel, lastApiReqTotalTokens])

    const handleMouseLeave = useCallback(() => setIsOpened(false), [])

    const handleFocus = useCallback(() => {
        setIsOpened(true)
    }, [])

    // Clicking the durable segment opens the summary straight to its breakdown.
    const handleDurableClick = useCallback(() => {
        setIsOpened(true)
        setDurableExpanded(true)
    }, [])

    useEffect(() => {
        if (!isOpened) setDurableExpanded(false)
    }, [isOpened])

    const handleCompactClick = useCallback(
        (event: React.MouseEvent<HTMLButtonElement>) => {
            if (compactTaskDisabled) return
            compactTrigger.current = event.currentTarget
            setIsOpened(false)
            setCompactOpen(true)
        },
        [compactTaskDisabled],
    )

    const handleOpenForceTruncateDialog = useCallback(() => {
        if (forceTruncateTaskDisabled || !forceTruncateAvailable || !onForceTruncateTask) return
        setForceTruncateConfirmation("")
        setForceTruncateDialogOpen(true)
    }, [forceTruncateAvailable, forceTruncateTaskDisabled, onForceTruncateTask])

    const handleConfirm = async () => {
        if (!compactTaskDisabled && (await onCompactTask?.())) setCompactOpen(false)
    }

    const handleForceTruncateDialogChange = useCallback((open: boolean) => {
        setForceTruncateDialogOpen(open)
        if (!open) setForceTruncateConfirmation("")
    }, [])

    const handleForceTruncateConfirm = useCallback(
        async (event: React.MouseEvent) => {
            event.preventDefault()
            event.stopPropagation()
            if (forceTruncateConfirmation !== "TRUNCATE") return
            const accepted = await onForceTruncateTask?.()
            if (accepted) handleForceTruncateDialogChange(false)
        },
        [forceTruncateConfirmation, handleForceTruncateDialogChange, onForceTruncateTask],
    )

    useEffect(() => {
        if (!onCompactTask) setCompactOpen(false)
    }, [onCompactTask])

    useEffect(() => {
        if (!forceTruncateAvailable || !onForceTruncateTask) handleForceTruncateDialogChange(false)
    }, [forceTruncateAvailable, handleForceTruncateDialogChange, onForceTruncateTask, taskId])

    // Close tooltip when clicking outside
    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            const target = event.target as Element
            const isInsideProgressBar = progressBarRef.current?.contains(target as Node)

            // Check if click is inside any tooltip content by looking for our custom class
            const isInsideTooltipContent = target.closest(".context-window-tooltip-content") !== null

            if (!isInsideProgressBar && !isInsideTooltipContent) {
                setIsOpened(false)
            }
        }

        if (isOpened) {
            document.addEventListener("mousedown", handleClickOutside)
            return () => document.removeEventListener("mousedown", handleClickOutside)
        }
    }, [isOpened])

    if (!tokenData) {
        return null
    }

    return (
        <div
            className="flex min-w-0 w-full flex-col my-1.5"
            data-testid="context-window-indicator"
            onMouseLeave={handleMouseLeave}>
            <div className="flex min-w-0 w-full flex-wrap gap-1.5 items-center text-sm">
                <div className="grid min-w-0 flex-1 grid-cols-[auto_minmax(2rem,1fr)] items-center gap-2 whitespace-nowrap">
                    <div className="flex items-center gap-1.5 text-sm tabular-nums" onMouseEnter={handleFocus}>
                        <span className="text-description" title={t("chatInput.context.currentTokens")}>
                            {formatTokenNumber(tokenData.used)}
                        </span>
                        <span className="text-description">/</span>
                        <span className="text-description" title={t("chatInput.context.maximumTokens")}>
                            {formatTokenNumber(tokenData.max)}
                        </span>
                    </div>
                    {/* Centered in the row so the bar sits on the same line as the token counts and the compact control. */}
                    <div
                        className="relative flex min-w-0 w-full items-center self-stretch"
                        data-testid="context-window-progress-track"
                        onMouseEnter={() => setIsOpened(true)}>
                        <HoverCard closeDelay={0} open={isOpened} openDelay={0}>
                            <HoverCardContent
                                arrowClassName="border-[color:var(--menu-stroke)] bg-[var(--menu-surface)] fill-[var(--menu-surface)]"
                                className="context-window-surface w-72 border-[color:var(--menu-stroke)] bg-[var(--menu-surface)] text-foreground"
                                data-context-window-surface="summary">
                                <ContextWindowSummary
                                    cacheReads={cacheReads}
                                    cacheWrites={cacheWrites}
                                    contextWindow={tokenData.max}
                                    durableExpanded={durableExpanded}
                                    indicatorViewModel={indicatorViewModel}
                                    onDurableExpandedChange={setDurableExpanded}
                                    percentage={tokenData.percentage}
                                    tokensIn={tokensIn}
                                    tokensOut={tokensOut}
                                    tokenUsed={tokenData.used}
                                />
                            </HoverCardContent>
                            <HoverCardTrigger asChild>
                                {/* TODO: Re-add role="slider", aria-value*, onKeyDown, onClick, and tabIndex
								    when click-to-set-threshold is implemented. See PR #9348 for context. */}
                                <div
                                    className="relative w-full text-foreground context-window-progress brightness-100"
                                    data-testid="context-window-tooltip-trigger"
                                    onFocus={handleFocus}
                                    ref={progressBarRef}
                                    tabIndex={0}>
                                    {contextWindowIndicator ? (
                                        <ContextWindowSegmentedProgress
                                            onDurableClick={handleDurableClick}
                                            snapshot={contextWindowIndicator}
                                        />
                                    ) : (
                                        <Progress
                                            aria-label={t("chatInput.context.progress")}
                                            indicatorStyle={{ backgroundColor: "var(--vscode-charts-green, #3fb950)" }}
                                            value={Math.min(100, Math.max(0, tokenData.percentage))}
                                        />
                                    )}
                                </div>
                            </HoverCardTrigger>
                        </HoverCard>
                    </div>
                </div>
                {onCompactTask && <CompactTaskButton disabled={compactTaskDisabled} onClick={handleCompactClick} />}
                {forceTruncateAvailable && onForceTruncateTask && (
                    <ForceTruncateTaskButton disabled={forceTruncateTaskDisabled} onSelect={handleOpenForceTruncateDialog} />
                )}
            </div>
            <Dialog onOpenChange={setCompactOpen} open={compactOpen}>
                <DialogContent
                    className="top-1/2 max-w-sm -translate-y-1/2 rounded-chat p-5"
                    hideClose
                    onCloseAutoFocus={(event) => {
                        event.preventDefault()
                        compactTrigger.current?.focus()
                    }}>
                    <DialogTitle>{t("chatInput.context.compactQuestion")}</DialogTitle>
                    <DialogDescription className="m-0">
                        {t("chatInput.context.title")} · {formatTokenNumber(tokenData.used)} / {formatTokenNumber(tokenData.max)}
                        {` (${tokenData.percentage.toFixed(1)}%)`}
                    </DialogDescription>
                    <div className="flex flex-wrap justify-end gap-2">
                        <DialogClose asChild>
                            <Button title={t("chatInput.context.keepTask")} type="button" variant="secondary">
                                {t("chatInput.common.cancel")}
                            </Button>
                        </DialogClose>
                        <Button
                            disabled={compactTaskDisabled}
                            onClick={handleConfirm}
                            title={t("chatInput.context.confirmCompact")}
                            type="button">
                            {t("chatInput.context.compactAction")}
                        </Button>
                    </div>
                </DialogContent>
            </Dialog>
            <AlertDialog onOpenChange={handleForceTruncateDialogChange} open={forceTruncateDialogOpen}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>
                            <AlertTriangle className="h-5 w-5 text-(--vscode-errorForeground)" />
                            {t("chatInput.context.truncateQuestion")}
                        </AlertDialogTitle>
                        <AlertDialogDescription>{t("chatInput.context.truncateWarning")}</AlertDialogDescription>
                    </AlertDialogHeader>
                    <div className="mt-4 space-y-2">
                        <label className="text-sm" htmlFor="force-truncate-confirmation">
                            <ChatUiText
                                slots={{ confirmation: <code>TRUNCATE</code> }}
                                text={t("chatInput.context.truncateConfirm", { confirmation: "{confirmation}" })}
                            />
                        </label>
                        <Input
                            aria-label={t("chatInput.context.truncateAria")}
                            id="force-truncate-confirmation"
                            onChange={(event) => setForceTruncateConfirmation(event.target.value)}
                            value={forceTruncateConfirmation}
                        />
                    </div>
                    <AlertDialogFooter>
                        <AlertDialogCancel autoFocus onClick={() => handleForceTruncateDialogChange(false)}>
                            {t("chatInput.common.cancel")}
                        </AlertDialogCancel>
                        <AlertDialogAction
                            disabled={forceTruncateConfirmation !== "TRUNCATE"}
                            onClick={handleForceTruncateConfirm}>
                            {t("chatInput.context.truncateAction")}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    )
}

export default memo(ContextWindow)

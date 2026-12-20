import { formatTokens } from "@shared/chat/foldUsage"
import type { UiMessage } from "@shared/ExtensionMessage"
import { type ReactNode, useState } from "react"
import { CopyButton } from "@/components/common/CopyButton"
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { localDateTime } from "@/utils/format"
import { useResultStats } from "./chat-view/hooks/useResultStats"
import { formatElapsedDuration } from "./chat-view/utils/attemptElapsed"
import { ToolUsageList } from "./ToolUsageList"

interface ResultHeaderProps {
    message?: UiMessage
    icon: ReactNode
    title: string
    content: string
    elapsedLabel?: string
}

const missing = "—"

function duration(ms: number) {
    return ms < 1000 ? `${ms}ms` : formatElapsedDuration(ms)
}

type Stats = NonNullable<ReturnType<typeof useResultStats>>

function ResultDetails({ stats }: { stats: Stats }) {
    const { t } = useUiTranslation()
    const [open, setOpen] = useState(false)
    const tokens = (count?: number) => (count === undefined ? missing : `${stats.estimated ? "~" : ""}${formatTokens(count)}`)
    const hit = stats.cacheHitRate === undefined ? missing : `${(stats.cacheHitRate * 100).toFixed(1)}%`
    const speed = stats.tps === undefined ? missing : `${stats.estimatedRate ? "~" : ""}${stats.tps.toFixed(1)}`
    const usageInfo = [
        t("chatRows.resultStats.tokenBreakdown", {
            input: String(stats.inputTokens ?? missing),
            output: String(stats.outputTokens ?? missing),
        }),
        stats.cacheReads !== undefined && t("chatInput.metrics.cacheRead", { value: stats.cacheReads }),
        stats.cacheWrites !== undefined && t("chatInput.metrics.cacheWrite", { value: stats.cacheWrites }),
    ]
    return (
        <div
            className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-left text-xs leading-5 tabular-nums"
            data-testid="result-stats">
            <span title={t("chatRows.resultStats.workBasis")}>
                {t("chatRows.resultStats.work")} {stats.workMs === undefined ? missing : duration(stats.workMs)}
            </span>
            <HoverCard closeDelay={80} onOpenChange={setOpen} open={open} openDelay={120}>
                <HoverCardTrigger asChild>
                    <button
                        aria-expanded={open}
                        className="cursor-pointer border-0 bg-transparent p-0 text-inherit [font:inherit] hover:text-link"
                        data-testid="result-tool-count"
                        onClick={() => setOpen(true)}
                        type="button">
                        {t("chatRows.resultStats.tools")} {stats.toolCalls}
                    </button>
                </HoverCardTrigger>
                <HoverCardContent
                    arrowClassName="hidden"
                    className="max-h-[50vh] w-60 max-w-[90vw] overflow-y-auto border-foreground/10 bg-code/90 p-2.5 text-xs backdrop-blur-md"
                    data-testid="result-tool-usage">
                    <ToolUsageList usage={stats.toolUsage} />
                    <div className="mt-1 border-t border-foreground/10 pt-1 text-description">
                        {t("chatRows.resultStats.compactions")}: {stats.compactions}
                    </div>
                </HoverCardContent>
            </HoverCard>
            <span>
                {t("chatRows.resultStats.rounds")} {stats.rounds}
            </span>
            <span className="flex flex-wrap gap-x-2" title={usageInfo.filter(Boolean).join("\n")}>
                <span>{t("chatInput.metrics.input", { value: tokens(stats.inputTokens) })}</span>
                <span>{t("chatInput.metrics.output", { value: tokens(stats.outputTokens) })}</span>
            </span>
            <span>
                {t("chatRows.resultStats.hit")} {hit}
            </span>
            <span title={t("chatRows.resultStats.rateBasis")}>TPS {speed}</span>
        </div>
    )
}

function ResultTimes({ stats, elapsedLabel }: { stats: Stats; elapsedLabel?: string }) {
    const { t } = useUiTranslation()
    const start = localDateTime(new Date(stats.startedAt))
    const end = localDateTime(new Date(stats.endedAt))
    const timeInfo = [
        `${t("chatRows.resultStats.start")}: ${start}`,
        `${t("chatRows.resultStats.end")}: ${end}`,
        stats.endedAt >= stats.startedAt && `${t("chatRows.resultStats.elapsed")}: ${duration(stats.endedAt - stats.startedAt)}`,
        elapsedLabel && `${t("chatRows.completion.elapsedTitle")}: ${elapsedLabel}`,
    ]
    return (
        <span
            className="flex min-w-0 flex-[1_1_11rem] flex-wrap items-center gap-x-1 text-xs leading-5 tabular-nums [&_time]:[font:inherit]"
            data-testid="result-times"
            title={timeInfo.filter(Boolean).join("\n")}>
            <span className="whitespace-nowrap">
                <time>{start}</time> –
            </span>
            <time className="whitespace-nowrap">{end}</time>
        </span>
    )
}

function HeaderContent({ icon, title, content, elapsedLabel, stats }: ResultHeaderProps & { stats?: Stats }) {
    return (
        <header className="mb-2 min-w-0 shrink-0 px-1 text-foreground" data-testid="result-header">
            <div className="flex items-center gap-2">
                {icon}
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
                    <span className="min-w-0 wrap-anywhere font-semibold">{title}</span>
                    {stats && <ResultTimes elapsedLabel={elapsedLabel} stats={stats} />}
                </div>
                <CopyButton className="shrink-0" textToCopy={content} />
            </div>
            {stats && <ResultDetails stats={stats} />}
        </header>
    )
}

function MeasuredHeader({ message, ...props }: ResultHeaderProps & { message: UiMessage }) {
    const stats = useResultStats(message)
    return <HeaderContent {...props} stats={stats} />
}

export function ResultHeader({ message, ...props }: ResultHeaderProps) {
    return message && !message.partial ? <MeasuredHeader {...props} message={message} /> : <HeaderContent {...props} />
}

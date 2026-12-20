import type { TaskActivity } from "@shared/proto/dline/task"
import { AlarmClockIcon } from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"

/** Folded commands keep the timer and actions on the command line, even in the sidebar. */
export const foldedCommandHeader = "grid grid-cols-[minmax(0,1fr)_max-content_max-content]"

/** The title may shrink, never the clock or the actions. Narrow cards put the title above them. */
export const timedHeader =
    "grid grid-cols-[minmax(0,1fr)_minmax(8rem,max-content)_minmax(7.5rem,max-content)] @max-[36rem]:grid-cols-[minmax(0,1fr)_auto] @max-[36rem]:gap-y-0 @max-[36rem]:[&>button]:col-span-2"

function elapsed(start: number, end: number) {
    const seconds = Math.max(0, Math.floor((end - start) / 1000))
    const minutes = Math.floor(seconds / 60)
    return minutes > 0 ? `${minutes}:${String(seconds % 60).padStart(2, "0")}` : `${seconds}s`
}

function TimeValue({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <span
                    aria-label={label}
                    className="inline-flex items-center gap-1 whitespace-nowrap"
                    data-testid={testId}
                    role="img"
                    tabIndex={0}>
                    {children}
                </span>
            </TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
        </Tooltip>
    )
}

interface RunTimingProps {
    kind: "command" | "subagent" | "mcp"
    startedAt?: number
    finishedAt?: number
    timeoutSeconds?: number
    active: boolean
}

export function RunTiming({ kind, startedAt, finishedAt, timeoutSeconds, active }: RunTimingProps) {
    const { t } = useUiTranslation()
    const [now, setNow] = useState(Date.now)
    const ticking = active && startedAt !== undefined && finishedAt === undefined
    useEffect(() => {
        if (!ticking) return
        const timer = window.setInterval(() => setNow(Date.now()), 1000)
        return () => window.clearInterval(timer)
    }, [ticking])
    const end = finishedAt ?? (ticking ? now : undefined)
    const duration = startedAt !== undefined && end !== undefined ? elapsed(startedAt, end) : undefined
    const timeout = timeoutSeconds && timeoutSeconds > 0 ? timeoutSeconds : undefined
    const limit = timeout && (kind === "subagent" && timeout % 60 === 0 ? `${timeout / 60}m` : `${timeout} s`)
    return (
        <span
            className="grid min-h-6 min-w-0 grid-cols-[6ch_auto] items-center gap-x-2 text-[11px] text-description tabular-nums"
            data-testid={`${kind}-timing`}>
            <span className="min-w-[6ch]">
                {duration && (
                    <TimeValue label={`${t("chatRows.resultStats.elapsed")}: ${duration}`} testId={`${kind}-elapsed`}>
                        {duration}
                    </TimeValue>
                )}
            </span>
            {limit && (
                <TimeValue
                    label={
                        kind === "subagent"
                            ? t("chatRows.subagent.runtime.timeoutAria", { duration: limit })
                            : t(`chatRows.activity.${kind}TimeoutAria`, { timeout: limit })
                    }
                    testId={`${kind}-runtime-timeout`}>
                    <AlarmClockIcon aria-hidden="true" className="size-[1em] shrink-0" style={{ fontSize: "inherit" }} />
                    <span className="leading-none">{limit}</span>
                </TimeValue>
            )}
        </span>
    )
}

export function CommandTiming({ activity }: { activity: TaskActivity }) {
    return (
        <RunTiming
            active={["running", "cancelling"].includes(activity.status)}
            finishedAt={activity.finishedAt}
            kind="command"
            startedAt={activity.createdAt}
            timeoutSeconds={activity.timeoutSeconds}
        />
    )
}

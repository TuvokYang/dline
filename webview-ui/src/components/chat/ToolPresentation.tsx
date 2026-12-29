import {
    AlarmClockIcon,
    BringToFrontIcon,
    CheckCheckIcon,
    CheckIcon,
    CircleCheckIcon,
    CircleHelpIcon,
    CirclePauseIcon,
    CircleSlashIcon,
    CircleXIcon,
    ClockIcon,
    LoaderCircleIcon,
    RotateCcwIcon,
    SendToBackIcon,
    SquareIcon,
} from "lucide-react"
import type { ComponentProps } from "react"
import { CopyButton } from "@/components/common/CopyButton"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"

export const toolIcon = "size-4 shrink-0"
export const fileToolIcon = "size-[12px] shrink-0"
// Clip the rail and the content together. An inner radius cuts gaps next to the rail.
export const toolRow = "relative min-w-0 overflow-hidden rounded-sm pl-[3px] text-foreground [&>.preview-disclosure]:rounded-none"
export const toolHeader = "flex min-h-8 min-w-0 items-center gap-1 px-1.5 py-1 hover:bg-toolbar-hover"
export const toolToggle =
    "flex min-h-6 min-w-0 flex-1 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left text-base leading-6 text-foreground focus-visible:-outline-offset-1"
export const toolDetail = "min-w-0 bg-foreground/5 text-xs wrap-anywhere"

function SkippedIcon(props: ComponentProps<"svg">) {
    return (
        <svg
            {...props}
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="2"
            viewBox="0 0 24 24">
            <circle cx="11" cy="15" r="3" />
            <path d="M2 15c2 0 2-10 9-10s7 10 11 10m-5 1 5-1-1-5" />
        </svg>
    )
}

const waiting = { icon: ClockIcon, tone: "text-[color:var(--tool-wait)]" }
const running = { icon: LoaderCircleIcon, tone: "text-[color:var(--tool-running)]" }
const stopped = { icon: CircleSlashIcon, tone: "text-foreground/80" }
const icons: Readonly<Record<string, { icon: typeof ClockIcon | typeof SkippedIcon; tone: string }>> = {
    pending: waiting,
    awaiting_approval: waiting,
    loading: running,
    running,
    cancelling: running,
    completed: { icon: CheckIcon, tone: "text-[color:var(--tool-success)]" },
    success: { icon: CircleCheckIcon, tone: "text-[color:var(--tool-success)]" },
    failed: { icon: CircleXIcon, tone: "text-[color:var(--tool-error)]" },
    timeout: { icon: AlarmClockIcon, tone: "text-[color:var(--tool-error)]" },
    cancelled: stopped,
    not_started: stopped,
    unverified: { icon: CircleHelpIcon, tone: "text-description" },
    interrupted: { icon: CirclePauseIcon, tone: "text-[color:var(--tool-interrupted)]" },
    skipped: { icon: SkippedIcon, tone: "text-foreground/75" },
}

export function statusTone(status: string) {
    return icons[status]?.tone ?? "text-foreground"
}

export function StatusRail({ status, testId }: { status: string; testId: string }) {
    return (
        <span
            aria-hidden="true"
            className={cn("pointer-events-none absolute inset-y-0 left-0 w-[3px] bg-current", statusTone(status))}
            data-testid={testId}
        />
    )
}

/** Reserve the widest translated label without adding other statuses to the accessible or searchable text. */
export function StatusLabel({ status, label, labels = [] }: { status: string; label: string; labels?: string[] }) {
    return (
        <span
            className={cn("inline-grid whitespace-nowrap text-base font-medium leading-5", statusTone(status))}
            data-testid="tool-status-label">
            {labels.map((value) => (
                <span
                    aria-hidden="true"
                    className="invisible col-start-1 row-start-1 before:content-[attr(data-label)]"
                    data-label={value}
                    key={value}
                />
            ))}
            <span className="col-start-1 row-start-1">{label}</span>
        </span>
    )
}

/** Status names come from each owning row. Only their visual treatment is shared. */
export function ToolStatusIcon({ status, testId }: { status: string; testId?: string }) {
    const Icon = icons[status]?.icon ?? ClockIcon
    return (
        <span className="inline-flex size-[1.25rem] shrink-0 items-center justify-center rounded-sm hover:bg-foreground/10">
            <Icon
                aria-hidden="true"
                className={cn("size-[1em]", statusTone(status), Icon === LoaderCircleIcon && "motion-safe:animate-spin")}
                data-testid={testId}
            />
        </span>
    )
}

export function ExecutionMode({
    background,
    compact,
    source = "command",
}: {
    background: boolean
    compact: boolean
    source?: "command" | "activity" | "subagent"
}) {
    const { t } = useUiTranslation()
    const Icon = background ? SendToBackIcon : BringToFrontIcon
    const label = t(background ? "chatRows.common.background" : "chatRows.common.foreground")
    return (
        <span
            aria-label={t("chatRows.common.executionMode", { mode: label })}
            className={cn(
                "inline-flex h-[1.5rem] shrink-0 items-center gap-1 rounded-full pl-[0.375rem] text-sm leading-5",
                compact ? "w-[1.5rem] hover:bg-foreground/10" : "pr-1.5",
                background ? "text-[color:var(--tool-running)]" : "text-[color:var(--tool-wait)]",
                !compact && "bg-current/20 inset-ring inset-ring-current/35",
            )}
            data-testid={`${source}-execution-mode`}
            role={source === "subagent" ? "status" : "img"}
            title={label}>
            <Icon aria-hidden="true" className="size-[0.75rem] shrink-0" />
            <span
                className={compact ? "sr-only" : undefined}
                data-testid={source === "activity" ? "activity-execution-mode-label" : undefined}>
                {label}
            </span>
        </span>
    )
}

const actionStyle =
    "inline-flex h-[1.5rem] shrink-0 cursor-pointer items-center justify-center gap-1 rounded-[4px] border-0 bg-transparent px-1 text-sm text-foreground shadow-none hover:bg-foreground/10 focus-visible:outline-solid focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-current disabled:cursor-default disabled:opacity-50"

export function ToolCopy({ textToCopy, ariaLabel }: Pick<ComponentProps<typeof CopyButton>, "textToCopy" | "ariaLabel">) {
    return <CopyButton ariaLabel={ariaLabel} className="shrink-0" textToCopy={textToCopy} />
}

const actionIcons = { cancel: SquareIcon, retry: RotateCcwIcon, finish: CheckCheckIcon }

type ActionProps = Omit<ComponentProps<"button">, "type"> & {
    action: keyof typeof actionIcons
    compact?: boolean
    children: string
}

export function ToolAction({ action, className, children, compact, ...props }: ActionProps) {
    const Icon = actionIcons[action]
    return (
        <button
            {...props}
            aria-label={children}
            className={cn(
                actionStyle,
                compact && "w-[1.5rem] p-0",
                "inset-ring inset-ring-current/35",
                action === "cancel" && "bg-error/20 text-[color:var(--tool-error)] hover:bg-error/30",
                action === "finish" && "bg-success/20 text-[color:var(--tool-success)] hover:bg-success/30",
                action === "retry" && "bg-link/15 text-[color:var(--tool-wait)] hover:bg-link/25",
                className,
            )}
            title={compact ? children : undefined}
            type="button">
            <Icon aria-hidden="true" className={cn("size-2", action === "cancel" && "fill-current")} />
            <span className={compact ? "sr-only" : undefined}>{children}</span>
        </button>
    )
}

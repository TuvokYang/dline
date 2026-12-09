import type { TaskActivityRuntimeConfig } from "@shared/proto/dline/task"
import { AlarmClockIcon } from "lucide-react"
import type { UiTranslator } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"

interface SubagentRuntimeConfigProps {
    runtime: TaskActivityRuntimeConfig | undefined
    /** Deadline the run was actually given, already resolved by the planner. */
    timeoutSeconds?: number
    className?: string
}

/**
 * One short unit for a deadline.
 *
 * Whole minutes stay exact for the values a run normally gets, so the label
 * reads the same as the request; anything else falls back to seconds rather
 * than rounding away what was applied.
 */
function formatTimeoutDuration(timeoutSeconds: number, t: UiTranslator): string {
    if (timeoutSeconds >= 60 && timeoutSeconds % 60 === 0) {
        return t("chatRows.subagent.runtime.timeoutMinutes", { minutes: (timeoutSeconds / 60).toLocaleString() })
    }
    return t("chatRows.subagent.runtime.timeoutSeconds", { seconds: timeoutSeconds.toLocaleString() })
}

/** Provider and model identifiers stay raw; only the words the product owns are translated. */
function thinkingLabel(runtime: TaskActivityRuntimeConfig, t: UiTranslator): string | undefined {
    if (runtime.reasoningEffort) return runtime.reasoningEffort
    if (runtime.thinkingBudgetTokens !== undefined) {
        return t("chatRows.common.tokens", { count: runtime.thinkingBudgetTokens.toLocaleString() })
    }
    if (runtime.thinkingEnabled !== undefined) {
        return runtime.thinkingEnabled
            ? t("chatRows.subagent.runtime.thinkingEnabled")
            : t("chatRows.subagent.runtime.thinkingDisabled")
    }
    return undefined
}

/** Display the effective runtime configuration captured by the subagent runner. */
export function SubagentRuntimeConfig({ runtime, timeoutSeconds, className }: SubagentRuntimeConfigProps) {
    const { t } = useUiTranslation()
    // A deadline is a run fact, not a model fact: it is shown even when the
    // runner captured no provider details, and a non-positive value means the
    // run had no deadline rather than an unknown one.
    const timeoutLabel = timeoutSeconds !== undefined && timeoutSeconds > 0 ? formatTimeoutDuration(timeoutSeconds, t) : undefined
    if (!runtime && !timeoutLabel) return null
    const items = [
        ["profile", t("chatRows.subagent.runtime.profile"), runtime?.profileName],
        ["provider", t("chatRows.subagent.runtime.provider"), runtime?.providerId],
        ["model", t("chatRows.subagent.runtime.model"), runtime?.modelId],
        ["api", t("chatRows.subagent.runtime.api"), runtime?.apiFormat],
        ["thinking", t("chatRows.subagent.runtime.thinking"), runtime ? thinkingLabel(runtime, t) : undefined],
    ].filter((item): item is [string, string, string] => Boolean(item[2]))
    const hasItems = items.length > 0 || Boolean(timeoutLabel)
    if (!hasItems) return null

    return (
        <span
            className={["inline-flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[10px] text-description", className]
                .filter(Boolean)
                .join(" ")}
            data-testid="subagent-runtime-config">
            {items.map(([id, label, value], index) => (
                <span
                    className="inline-flex min-w-0 items-center gap-0.5"
                    key={id}
                    title={t("chatRows.subagent.runtime.value", { label, value })}>
                    {index > 0 && <span aria-hidden="true">·</span>}
                    <span>{`${label}:`}</span>
                    <span className="min-w-0 truncate font-mono text-foreground">{value}</span>
                </span>
            ))}
            {timeoutLabel && (
                <span
                    aria-label={t("chatRows.subagent.runtime.timeoutAria", { duration: timeoutLabel })}
                    className="inline-flex min-w-0 items-center gap-1"
                    data-testid="subagent-runtime-timeout"
                    role="img"
                    title={t("chatRows.subagent.runtime.timeoutAria", { duration: timeoutLabel })}>
                    {items.length > 0 && <span aria-hidden="true">·</span>}
                    <AlarmClockIcon aria-hidden="true" className="size-[11px] shrink-0" />
                    <span className="leading-none">{timeoutLabel}</span>
                </span>
            )}
        </span>
    )
}

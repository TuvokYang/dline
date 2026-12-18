import type { WebToolPresentationStatus } from "@shared/web-tools"
import { TriangleAlertIcon } from "lucide-react"
import { type ReactNode, useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { PreviewDisclosure } from "./PreviewDisclosure"
import { StatusLabel, StatusRail, toolRow } from "./ToolPresentation"

interface ToolCardHeaderProps {
    icon: ReactNode
    title: string
    target?: string
    error?: string
    errorCode?: string
    result?: string
    status?: WebToolPresentationStatus
    pendingApproval: boolean
    kind: "web-fetch" | "web-search" | "code-execution"
    children: ReactNode
}

/** The operation, target and outcome stay visible when the result is folded. */
export default function ToolCardHeader({
    icon,
    title,
    target,
    error,
    errorCode,
    result,
    status,
    pendingApproval,
    kind,
    children,
}: ToolCardHeaderProps) {
    const { t } = useUiTranslation()
    const state = pendingApproval ? "awaiting_approval" : (status ?? "unknown")
    const web = kind !== "code-execution"
    const [expanded, setExpanded] = useState(true)
    const timeout = error?.trim().match(/^(?:web fetch |request )?(?:timeout|timed out)(?: after (\d+) seconds)?[.!]?$/i)
    const reason = timeout ? `${t("chatRows.tool.timeout")}${timeout[1] ? ` (${timeout[1]} s)` : ""}` : error
    const failure = (reason || errorCode) && (
        <span className="inline-flex min-w-0 items-center gap-1 text-xs text-error" data-testid={`${kind}-error`}>
            <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-[1em] shrink-0" />
            <span className={expanded ? "ph-no-capture wrap-anywhere" : "ph-no-capture truncate"}>
                {errorCode && <span data-testid={`${kind}-error-code`}>{errorCode}</span>}
                {errorCode && reason && errorCode !== reason && " · "}
                {reason !== errorCode && reason}
            </span>
        </span>
    )
    const label = state === "deferred" ? t("chatRows.webSearch.deferred") : t(`chatRows.common.status.${state}`)
    return (
        <div
            className={cn(
                toolRow,
                web && "flex flex-col [&>.preview-disclosure]:flex [&>.preview-disclosure]:flex-col",
                web && "[&>.preview-disclosure]:max-h-[calc(80cqh-var(--spacing)*2.5)]",
                kind === "web-search" && "max-h-[40vh]",
            )}
            data-status={state}
            data-testid={`${kind}-card`}>
            {expanded && <StatusRail status={state} testId={`${kind}-accent`} />}
            <PreviewDisclosure
                actions={
                    <span className="flex max-w-[55%] shrink-0 items-center gap-1.5" data-testid={`${kind}-status`}>
                        {!expanded && failure}
                        <StatusLabel label={label} status={state} />
                    </span>
                }
                bodyClassName={cn(
                    "min-h-0 overflow-y-auto overscroll-contain p-2 select-text",
                    web
                        ? "flex flex-col gap-2 [@container(height<20rem)]:gap-1 [@container(height<20rem)]:py-1"
                        : "max-h-[40vh] space-y-2",
                )}
                expansion={{ expanded, onToggle: () => setExpanded((current) => !current) }}
                headerTestId={`${kind}-header`}
                icon={icon}
                title={
                    !expanded && target ? (
                        <span className="flex items-baseline gap-1.5">
                            <span className="shrink-0">{title}</span>
                            <bdi className="ph-no-capture truncate text-description">{target}</bdi>
                            {result && <span className="shrink-0 text-description">{result}</span>}
                        </span>
                    ) : (
                        <>
                            {title}
                            {!expanded && result && <span className="ml-1.5 text-description">{result}</span>}
                        </>
                    )
                }>
                {expanded && failure}
                {/* PreviewDisclosure hides the body without resetting the two web disclosures. */}
                {(web || expanded) && children}
            </PreviewDisclosure>
        </div>
    )
}

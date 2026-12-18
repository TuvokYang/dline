import type { LoadCapabilityDetail, LoadCapabilityPayload } from "@shared/load-capabilities"
import { BookOpenIcon, ChevronRightIcon, ServerIcon, WorkflowIcon } from "lucide-react"
import { useMemo } from "react"
import { type UiMessageKey, type UiTranslator } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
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
} from "./ToolPresentation"

interface LoadCapabilityRowProps {
    activity?: boolean
    payload: LoadCapabilityPayload
    isExpanded: boolean
    onToggleExpand: () => void
}

/** The capability kinds name product concepts, so they are translated; the payload name is not. */
const KIND_LABEL_KEYS = {
    mcp: undefined,
    skill: "chatRows.capability.kind.skill",
    workflow: "chatRows.capability.kind.workflow",
} as const satisfies Record<LoadCapabilityPayload["kind"], UiMessageKey | undefined>

/**
 * Render a structured load_xxx tool result row.
 *
 * @param props Component props containing payload and expansion state.
 * @returns React element for loading, completed, or failed capability load states.
 */
export default function LoadCapabilityRow({ activity, payload, isExpanded, onToggleExpand }: LoadCapabilityRowProps) {
    const { t } = useUiTranslation()
    const title = useMemo(() => buildTitle(payload, t), [payload, t])
    const canExpand =
        payload.status !== "loading" && !!(payload.details?.length || payload.body || payload.summary || payload.error)
    const open = canExpand && isExpanded
    const Icon = { skill: BookOpenIcon, workflow: WorkflowIcon, mcp: ServerIcon }[payload.kind]
    return (
        <div
            className={cn(toolRow, "chat-output-stack overflow-y-hidden")}
            data-kind={payload.kind}
            data-status={payload.status}
            data-testid="capability-row">
            {(activity || open) && <StatusRail status={payload.status} testId="capability-accent" />}
            <div className={cn(toolHeader, "shrink-0", open && "bg-foreground/5")}>
                <button
                    aria-expanded={canExpand ? open : undefined}
                    className={cn(toolToggle, "whitespace-nowrap", !canExpand && "cursor-default")}
                    disabled={!canExpand}
                    onClick={canExpand ? onToggleExpand : undefined}
                    type="button">
                    <span className={cn("inline-flex shrink-0 items-center gap-1", statusTone(payload.status))}>
                        <Icon aria-hidden="true" className={toolIcon} />
                        <ToolStatusIcon status={payload.status} />
                        <StatusLabel label={title} status={payload.status} />
                    </span>
                    <span className="ph-no-capture min-w-0 truncate font-medium" title={payload.name}>
                        {payload.name || t("chatRows.capability.unnamed")}
                    </span>
                    {payload.source && <span className="shrink-0 text-sm text-description">{payload.source}</span>}
                    {canExpand && (
                        <ChevronRightIcon aria-hidden="true" className={cn("size-3.5 shrink-0", open && "rotate-90")} />
                    )}
                </button>
            </div>
            {open && <ExpandedContent {...payload} />}
        </div>
    )
}

/** Keep metadata, schema and instructions in one scrollport below the fixed heading. */
function ExpandedContent({ details = [], body, summary, error }: LoadCapabilityPayload) {
    return (
        <div className={cn(toolDetail, "flex min-h-0 flex-col py-2 text-sm")}>
            <div
                className="themed-scrollbar min-h-0 space-y-2 overflow-y-auto px-2.5"
                data-testid="load-capability-details-scroll">
                {error && <div className="ph-no-capture whitespace-pre-wrap text-error">{error}</div>}
                {!details.length && summary && <div className="ph-no-capture whitespace-pre-wrap">{summary}</div>}
                {details.length > 0 && (
                    <dl className="m-0 space-y-1">
                        {details.map((detail) => (
                            <div className="grid grid-cols-[min(38%,120px)_minmax(0,1fr)] gap-2" key={detail.label}>
                                <dt className="text-description">{detail.label}</dt>
                                <dd className="ph-no-capture m-0 whitespace-pre-wrap wrap-anywhere">
                                    {formatDetail(detail.value)}
                                </dd>
                            </div>
                        ))}
                    </dl>
                )}
                {body && (
                    <pre className="ph-no-capture m-0 overflow-visible whitespace-pre-wrap wrap-anywhere text-xs">{body}</pre>
                )}
            </div>
        </div>
    )
}

/**
 * Build the row title from payload state.
 *
 * @param payload Load capability payload.
 * @param t Translator of the rendering surface.
 * @returns Human-readable row title.
 */
function buildTitle(payload: LoadCapabilityPayload, t: UiTranslator): string {
    const kindKey = KIND_LABEL_KEYS[payload.kind]
    // A local MCP tool is named by the protocol, so its acronym stays untranslated.
    const kind = kindKey ? t(kindKey) : "MCP"
    if (payload.status === "loading") {
        return t("chatRows.capability.loading", { kind })
    }
    if (payload.status === "failed") {
        return t("chatRows.capability.failed", { kind })
    }
    return t("chatRows.capability.loaded", { kind })
}

function formatDetail(value: LoadCapabilityDetail["value"]): string {
    return typeof value === "string" ? value : JSON.stringify(value, null, 2)
}

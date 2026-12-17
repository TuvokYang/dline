import type { LoadCapabilityDetail, LoadCapabilityPayload } from "@shared/load-capabilities"
import { BookOpenIcon, ChevronRightIcon, ServerIcon, WorkflowIcon } from "lucide-react"
import { useMemo } from "react"
import { type UiMessageKey, type UiTranslator } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { TOOL_RESPONSE_SCROLL_CLASS } from "./constants"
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
    const details = payload.details ?? []
    const canExpand = payload.status === "completed" && (details.length > 0 || !!payload.body)
    const open = canExpand && isExpanded
    const Icon = { skill: BookOpenIcon, workflow: WorkflowIcon, mcp: ServerIcon }[payload.kind]
    return (
        <div
            className={cn(toolRow, "chat-output-stack overflow-y-auto")}
            data-kind={payload.kind}
            data-status={payload.status}
            data-testid="capability-row">
            {(activity || open) && <StatusRail status={payload.status} testId="capability-accent" />}
            <div className={cn(toolHeader, "shrink-0", open && "bg-foreground/5")}>
                <button
                    aria-expanded={canExpand ? open : undefined}
                    className={cn(toolToggle, "flex-wrap gap-y-0 wrap-anywhere", !canExpand && "cursor-default")}
                    disabled={!canExpand}
                    onClick={canExpand ? onToggleExpand : undefined}
                    type="button">
                    <span className={cn("inline-flex items-center gap-1", statusTone(payload.status))}>
                        <Icon aria-hidden="true" className={toolIcon} />
                        <ToolStatusIcon status={payload.status} />
                        <StatusLabel label={title} status={payload.status} />
                    </span>
                    <span className="ph-no-capture min-w-0 font-medium">{payload.name || t("chatRows.capability.unnamed")}</span>
                    {payload.source && <span className="text-sm text-description">{payload.source}</span>}
                    {canExpand && <ChevronRightIcon aria-hidden="true" className={cn("size-3.5", open && "rotate-90")} />}
                    {payload.summary && (
                        <span className="ph-no-capture basis-full text-sm text-description">{payload.summary}</span>
                    )}
                    {payload.error && <span className="ph-no-capture basis-full text-sm text-error">{payload.error}</span>}
                </button>
            </div>
            {open && <ExpandedContent body={payload.body} details={details} />}
        </div>
    )
}

/**
 * Render expanded capability details and body.
 *
 * @param props Details and optional body content.
 * @returns Expanded detail section.
 */
function ExpandedContent({ details, body }: { details: LoadCapabilityDetail[]; body?: string }) {
    return (
        <div
            className={cn(toolDetail, "px-2.5 py-2 text-sm", TOOL_RESPONSE_SCROLL_CLASS)}
            data-testid="load-capability-details-scroll">
            {details.length > 0 ? (
                <dl className="space-y-1">
                    {details.map((detail) => (
                        <div className="grid grid-cols-[min(38%,120px)_minmax(0,1fr)] gap-2" key={detail.label}>
                            <dt className="text-description">{detail.label}</dt>
                            <dd className="ph-no-capture whitespace-pre-wrap break-words">{formatDetail(detail.value)}</dd>
                        </div>
                    ))}
                </dl>
            ) : null}
            {body ? (
                <pre className="ph-no-capture mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words text-xs">{body}</pre>
            ) : null}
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

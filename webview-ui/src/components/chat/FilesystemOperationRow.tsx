import type { FilesystemOperationPresentation } from "@shared/filesystem-operation"
import {
    ChevronDown,
    ChevronRight,
    Copy,
    FileMinus,
    FilePlus,
    FileX,
    FolderPlus,
    FolderX,
    MoveRight,
    TextCursorInput,
    Trash2,
    TriangleAlert,
    Unlink,
} from "lucide-react"
import { useId } from "react"
import { EditorFileLink } from "@/components/common/EditorFileLink"
import type { UiTranslator } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { fileToolIcon, statusTone, ToolStatusIcon } from "./ToolPresentation"

type Operation = FilesystemOperationPresentation

function operationIcon({ operation, entryKind }: Operation) {
    switch (operation) {
        case "create":
            return entryKind === "directory" ? FolderPlus : FilePlus
        case "delete":
            return entryKind ? { file: FileX, directory: FolderX, link: Unlink }[entryKind] : Trash2
        case "copy":
            return Copy
        case "move":
            return MoveRight
        case "rename":
            return TextCursorInput
    }
}

function approvalNotice({ operation, entryKind, recursive, overwrite }: Operation, t: UiTranslator) {
    if (operation === "delete") {
        if (entryKind === "file") return t("chatRows.filesystem.deleteFile")
        if (entryKind === "link") return t("chatRows.filesystem.deleteLink")
        if (entryKind === "directory") return t(recursive ? "chatRows.filesystem.deleteTree" : "chatRows.filesystem.deleteEmpty")
        return t("chatRows.filesystem.deleteUnspecified", { recursive })
    }
    if (operation === "create") return overwrite && entryKind !== "directory" ? t("chatRows.filesystem.truncate") : null
    const notices = []
    if (overwrite) notices.push(t("chatRows.filesystem.replace", { recursive }))
    if (operation === "move") notices.push(t("chatRows.filesystem.moveSource"))
    if (operation === "rename") notices.push(t("chatRows.filesystem.renameSource"))
    return notices.join(" ")
}

function fileTargets({ operation, entryKind, status }: Operation) {
    const transfer = operation === "copy" || operation === "move" || operation === "rename"
    const file = entryKind !== "directory"
    const failed = status === "failed" || status === "partial"
    return {
        source: file && (failed || (operation === "copy" && status === "completed")),
        destination: file && transfer && status === "completed",
    }
}

function PathLabel({ path, linked, compact = false }: { path: string; linked: boolean; compact?: boolean }) {
    const content = linked ? (
        <EditorFileLink className="relative cursor-pointer text-link hover:underline" path={path}>
            {path}
        </EditorFileLink>
    ) : (
        path
    )
    if (!compact) return content
    // Truncate each end independently, keeping both filenames reachable in a narrow sidebar.
    return (
        <span className="ph-no-capture min-w-0 truncate text-left" dir="rtl">
            <bdi dir="ltr">{content}</bdi>
        </span>
    )
}

function OperationHint({ text, id, warning }: { text: string; id?: string; warning?: boolean }) {
    return (
        <span className={cn("inline-flex min-w-0 items-center gap-1", warning && "shrink-0 text-warning")} id={id}>
            <TriangleAlert aria-hidden="true" className="size-[1em] shrink-0" />
            <span className={cn("truncate", warning && "@max-[280px]:sr-only")}>{text}</span>
        </span>
    )
}

interface RowProps {
    presentation: Operation
    isExpanded: boolean
    onToggleExpand: () => void
}

export function FilesystemOperationRow({ presentation, isExpanded, onToggleExpand }: RowProps) {
    const { t } = useUiTranslation()
    const detailsId = useId()
    const { operation, entryKind, source, destination, status, scope, counts, failureCode, removedDestination } = presentation
    const pending = status === "pending"
    const failed = status === "failed" || status === "partial"
    const cleared = operation === "create" && !!counts?.modified
    const Icon = cleared ? FileMinus : operationIcon(presentation)
    const Chevron = isExpanded ? ChevronDown : ChevronRight
    const notice = pending && approvalNotice(presentation, t)
    const risk = presentation.isSafe === false ? t("chatRows.filesystem.riskSource") : undefined
    const targets = fileTargets(presentation)
    const label = cleared ? t("chatRows.filesystem.truncated") : t("chatRows.filesystem.title", { operation, entryKind })
    const paths = destination ? `${source} → ${destination}` : source
    const statusLabel = t(`chatRows.filesystem.${status}`)
    const reason = !isExpanded && failed && failureCode ? t("chatRows.filesystem.reason", { code: failureCode }) : undefined
    const reasonId = useId()
    return (
        <section
            className="file-edit-list @container flex max-h-[60vh] min-h-0 min-w-0 flex-col overflow-hidden rounded-sm"
            data-status={status}
            data-testid="filesystem-operation">
            <div
                className={cn(
                    "relative flex min-h-7 shrink-0 items-center gap-1.5 px-1.5 text-sm text-foreground",
                    isExpanded ? "bg-foreground/15" : "hover:bg-toolbar-hover",
                )}>
                <button
                    aria-controls={isExpanded ? detailsId : undefined}
                    aria-describedby={reason ? reasonId : undefined}
                    aria-expanded={isExpanded}
                    aria-label={[label, paths, statusLabel, risk].filter(Boolean).join(" ")}
                    className="flex shrink-0 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 font-medium text-foreground after:absolute after:inset-0 focus-visible:-outline-offset-2"
                    onClick={onToggleExpand}
                    title={risk ? `${paths}\n${risk}` : paths}
                    type="button">
                    <span className="flex shrink-0 items-center gap-1 p-0.5 text-description">
                        <Chevron aria-hidden="true" className="size-3.5" />
                        <Icon aria-hidden="true" className={cn(fileToolIcon, failed && "text-error")} />
                    </span>
                    {label}
                </button>
                <div className="flex min-w-0 flex-1 items-center gap-1">
                    <PathLabel compact linked={targets.source} path={source} />
                    {destination && (
                        <>
                            <span className="shrink-0">→</span>
                            <PathLabel compact linked={targets.destination} path={destination} />
                        </>
                    )}
                </div>
                <span
                    className={cn(
                        "inline-flex min-w-0 shrink-0 items-center gap-1 text-xs",
                        (reason || risk) && "max-w-[55%]",
                        statusTone(failed ? "failed" : status),
                    )}>
                    {reason && <OperationHint id={reasonId} text={reason} />}
                    {risk && <OperationHint text={t("chatRows.filesystem.risk")} warning />}
                    {status === "running" && <ToolStatusIcon status={status} />}
                    <span className="shrink-0">{statusLabel}</span>
                </span>
            </div>
            {isExpanded && (
                <div
                    className="min-h-0 space-y-1 overflow-y-auto overscroll-x-contain bg-foreground/5 p-2 [overflow-wrap:anywhere]"
                    id={detailsId}>
                    <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
                        <dt className="text-description">
                            {t(destination ? "chatRows.filesystem.source" : "chatRows.filesystem.target")}
                        </dt>
                        <dd className="ph-no-capture m-0 select-text font-mono">
                            <PathLabel linked={targets.source} path={source} />
                        </dd>
                        {destination && (
                            <>
                                <dt className="text-description">{t("chatRows.filesystem.destination")}</dt>
                                <dd className="ph-no-capture m-0 select-text font-mono">
                                    <PathLabel linked={targets.destination} path={destination} />
                                </dd>
                            </>
                        )}
                        <dt className="text-description">{t("chatRows.filesystem.scope")}</dt>
                        <dd className="m-0">{t(`chatRows.filesystem.${scope}`)}</dd>
                    </dl>
                    {pending && <div className="text-description">{t("chatRows.filesystem.flags", presentation)}</div>}
                    {pending && (notice || scope === "external") && (
                        <div className="flex items-start gap-1.5 text-foreground">
                            <TriangleAlert aria-hidden="true" className="mt-1 shrink-0 text-warning" size={12} />
                            <div className="min-w-0">
                                {notice && <div>{notice}</div>}
                                {scope === "external" && <div>{t("chatRows.filesystem.externalWarning")}</div>}
                            </div>
                        </div>
                    )}
                    {status === "completed" && operation === "delete" && entryKind && (
                        <div>{t("chatRows.filesystem.deleted", { kind: entryKind })}</div>
                    )}
                    {removedDestination && <div>{t("chatRows.filesystem.destinationRemoved", { kind: removedDestination })}</div>}
                    {cleared && <div>{t("chatRows.filesystem.cleared")}</div>}
                    {failureCode && <div className="text-error">{t("chatRows.filesystem.error", { code: failureCode })}</div>}
                    {counts && (
                        <div className="text-description">
                            {t("chatRows.filesystem.counts", counts) || t("chatRows.filesystem.noChanges")}
                        </div>
                    )}
                </div>
            )}
        </section>
    )
}

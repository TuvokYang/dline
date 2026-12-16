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
import type { UiTranslator } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"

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

function PathLabel({ path }: { path: string }) {
    // Keep the filename visible when the sidebar cannot fit the full path.
    return (
        <span className="ph-no-capture min-w-0 flex-1 truncate text-left" dir="rtl" title={path}>
            <bdi dir="ltr">{path}</bdi>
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
    return (
        <section
            className="min-w-0 overflow-hidden rounded-sm border border-editor-group-border bg-code"
            data-status={status}
            data-testid="filesystem-operation">
            <button
                aria-controls={isExpanded ? detailsId : undefined}
                aria-expanded={isExpanded}
                className="flex w-full cursor-pointer items-center gap-2 border-0 bg-code p-2 text-left text-foreground transition-colors hover:bg-toolbar-hover focus-visible:-outline-offset-2"
                onClick={onToggleExpand}
                type="button">
                <Icon aria-hidden="true" className={cn("shrink-0", failed ? "text-error" : "text-description")} size={16} />
                <span className="shrink-0 font-medium">
                    {cleared ? t("chatRows.filesystem.truncated") : t("chatRows.filesystem.title", { operation, entryKind })}
                </span>
                <PathLabel path={destination ? `${source} → ${destination}` : source} />
                <span className={cn("shrink-0 text-xs", failed ? "text-error" : "text-description")}>
                    {t(`chatRows.filesystem.${status}`)}
                </span>
                <Chevron aria-hidden="true" className="shrink-0 text-description" size={16} />
            </button>
            {isExpanded && (
                <div className="space-y-1 border-t border-editor-group-border p-2 [overflow-wrap:anywhere]" id={detailsId}>
                    <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
                        <dt className="text-description">
                            {t(destination ? "chatRows.filesystem.source" : "chatRows.filesystem.target")}
                        </dt>
                        <dd className="ph-no-capture m-0 select-text font-mono">{source}</dd>
                        {destination && (
                            <>
                                <dt className="text-description">{t("chatRows.filesystem.destination")}</dt>
                                <dd className="ph-no-capture m-0 select-text font-mono">{destination}</dd>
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

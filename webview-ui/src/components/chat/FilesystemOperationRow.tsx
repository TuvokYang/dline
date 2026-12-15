import type { FilesystemOperationPresentation } from "@shared/filesystem-operation"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"

const OPERATIONS = {
    create: "chatRows.filesystem.create",
    delete: "chatRows.filesystem.delete",
    copy: "chatRows.filesystem.copy",
    move: "chatRows.filesystem.move",
    rename: "chatRows.filesystem.rename",
} as const

const STATUSES = {
    pending: "chatRows.filesystem.pending",
    completed: "chatRows.filesystem.completed",
    failed: "chatRows.filesystem.failed",
    partial: "chatRows.filesystem.partial",
    cancelled: "chatRows.filesystem.cancelled",
} as const

export function FilesystemOperationRow({ presentation }: { presentation: FilesystemOperationPresentation }) {
    const { t } = useUiTranslation()
    const { operation, source, destination, status, scope, recursive, overwrite, destructive, counts } = presentation
    return (
        <section
            className="min-w-0 rounded-sm border border-editor-group-border bg-code p-2.5"
            data-status={status}
            data-testid="filesystem-operation">
            <header className="flex flex-wrap items-baseline justify-between gap-x-2">
                <strong>{t(OPERATIONS[operation])}</strong>
                <span className="text-description">{t(STATUSES[status])}</span>
            </header>
            <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2">
                <dt>{t(destination ? "chatRows.filesystem.source" : "chatRows.filesystem.target")}</dt>
                <dd className="ph-no-capture m-0 font-mono [overflow-wrap:anywhere]">{source}</dd>
                {destination ? (
                    <>
                        <dt>{t("chatRows.filesystem.destination")}</dt>
                        <dd className="ph-no-capture m-0 font-mono [overflow-wrap:anywhere]">{destination}</dd>
                    </>
                ) : null}
                <dt>{t("chatRows.filesystem.scope")}</dt>
                <dd className="m-0">
                    {t(scope === "external" ? "chatRows.filesystem.external" : "chatRows.filesystem.workspace")}
                </dd>
            </dl>
            <p className="m-0 mt-1 text-description">{t("chatRows.filesystem.flags", { recursive, overwrite })}</p>
            {destructive ? (
                <p className="m-0 mt-1 text-warning">
                    {t(scope === "external" ? "chatRows.filesystem.externalWarning" : "chatRows.filesystem.warning")}
                </p>
            ) : null}
            {counts ? <p className="m-0 mt-1 text-description">{t("chatRows.filesystem.counts", counts)}</p> : null}
        </section>
    )
}

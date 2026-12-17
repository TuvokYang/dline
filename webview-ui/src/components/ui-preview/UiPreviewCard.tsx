import type { UiPreviewCard as PreviewCard } from "@shared/ui-preview"
import { VSCodeButton } from "@vscode/webview-ui-toolkit/react"
import { useState } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { TaskServiceClient } from "@/services/grpc-client"

export function UiPreviewCard({ preview }: { preview: PreviewCard }) {
    const { taskViewState } = useExtensionState()
    const { t } = useUiTranslation()
    const [opening, setOpening] = useState(false)
    const [failed, setFailed] = useState(false)

    async function openEditor() {
        if (!taskViewState?.taskInstanceId || opening) return
        setOpening(true)
        setFailed(false)
        try {
            await TaskServiceClient.openUiPreview({
                taskId: taskViewState.taskId,
                taskInstanceId: taskViewState.taskInstanceId,
                previewId: preview.previewId,
                versionId: preview.versionId,
            })
        } catch {
            setFailed(true)
        } finally {
            setOpening(false)
        }
    }

    return (
        <section className="min-w-0 rounded-sm border border-editor-group-border bg-code p-2.5" data-testid="ui-preview-card">
            <div className="flex flex-wrap items-center gap-2">
                <span aria-hidden="true" className="codicon codicon-preview" />
                <strong className="min-w-0 break-words">{preview.title}</strong>
                <span className="text-description">{(preview.mediaFormat ?? preview.framework).toUpperCase()}</span>
            </div>
            <p className="m-0 mt-1 text-description">
                {t("chatRows.uiPreview.version", { version: preview.versionId.slice(0, 8) })}
            </p>
            {!preview.mediaFormat && <p className="m-0 text-description">{t("chatRows.uiPreview.noThumbnail")}</p>}
            <VSCodeButton
                appearance="secondary"
                className="mt-2"
                disabled={opening || !taskViewState?.taskInstanceId}
                onClick={() => void openEditor()}>
                {t("chatRows.uiPreview.open")}
            </VSCodeButton>
            {failed ? <p role="alert">{t("chatRows.uiPreview.openFailed")}</p> : null}
        </section>
    )
}

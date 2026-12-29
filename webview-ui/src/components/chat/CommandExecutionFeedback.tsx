import { BooleanRequest } from "@shared/proto/dline/common"
import { SendToBackIcon } from "lucide-react"
import { useRef, useState } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { UiServiceClient } from "@/services/grpc-client"

/** A compact notice inside the original command card, never a replay or an automatic engine switch. */
export function CommandExecutionFeedback({ status }: { status: string }) {
    const { t } = useUiTranslation()
    const { vscodeTerminalExecutionMode, taskViewState } = useExtensionState()
    const key = JSON.stringify([taskViewState?.taskId, taskViewState?.taskInstanceId])
    const currentKey = useRef(key)
    currentKey.current = key
    const inFlight = useRef<{ key: string }>()
    const [state, setState] = useState<{ key: string; pending: boolean; failed?: boolean }>()
    if (status !== "not_started" && status !== "unverified") return null
    const backgroundEnabled = vscodeTerminalExecutionMode === "backgroundExec"
    const pending = state?.key === key && state.pending
    const failed = !backgroundEnabled && state?.key === key && state.failed

    async function enableBackground() {
        if (backgroundEnabled || inFlight.current?.key === key) return
        const request = { key }
        inFlight.current = request
        setState({ key, pending: true })
        try {
            const response = await UiServiceClient.setTerminalExecutionMode(BooleanRequest.create({ value: true }))
            if (inFlight.current === request && currentKey.current === key) {
                setState({ key, pending: false, failed: response.value !== "backgroundExec" })
            }
        } catch {
            if (inFlight.current === request && currentKey.current === key) setState({ key, pending: false, failed: true })
        } finally {
            if (inFlight.current === request) inFlight.current = undefined
        }
    }

    return (
        <div className="space-y-1 px-2 py-1 text-xs text-description" data-testid="command-execution-feedback">
            <div>{t(status === "not_started" ? "chatRows.command.notStarted" : "chatRows.command.unverified")}</div>
            {status === "not_started" && (
                <>
                    <button
                        className="inline-flex min-h-6 cursor-pointer items-center gap-1 rounded-sm border-0 bg-transparent px-1 text-left text-xs text-foreground hover:bg-toolbar-hover focus-visible:-outline-offset-1 disabled:cursor-default disabled:opacity-60"
                        disabled={backgroundEnabled || pending}
                        onClick={() => void enableBackground()}
                        type="button">
                        <SendToBackIcon aria-hidden="true" className="size-3 shrink-0" />
                        {t(backgroundEnabled ? "chatRows.command.backgroundEnabled" : "chatRows.command.useBackground")}
                    </button>
                    {failed && <div role="status">{t("chatRows.command.backgroundFailed")}</div>}
                </>
            )}
        </div>
    )
}

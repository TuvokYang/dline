import { VSCodeButton, VSCodeCheckbox } from "@vscode/webview-ui-toolkit/react"
import { AlertTriangle, Loader2, X } from "lucide-react"
import { memo, type ReactNode, useCallback, useState } from "react"
import { Button } from "@/components/ui/button"
import type { UiMessageArgs } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { UiText } from "@/i18n/UiText"

interface DeleteWorktreeModalProps {
    open: boolean
    onClose: () => void
    onConfirm: (deleteBranch: boolean) => Promise<void>
    worktreePath: string
    branchName: string
}

const DeleteWorktreeModal = ({ open, onClose, onConfirm, worktreePath, branchName }: DeleteWorktreeModalProps) => {
    const { t } = useUiTranslation()
    const [isDeleting, setIsDeleting] = useState(false)
    const [deleteBranch, setDeleteBranch] = useState(false)

    const handleDelete = useCallback(async () => {
        setIsDeleting(true)
        try {
            await onConfirm(deleteBranch)
            onClose()
        } finally {
            setIsDeleting(false)
            setDeleteBranch(false)
        }
    }, [onConfirm, onClose, deleteBranch])

    if (!open) {
        return null
    }

    return (
        <div
            className="fixed inset-0 bg-black/50 flex items-center justify-center z-50"
            onClick={(e) => {
                if (e.target === e.currentTarget && !isDeleting) {
                    onClose()
                }
            }}>
            <div className="composer-menu worktree-dialog relative w-[400px] max-w-[90vw] rounded-lg border border-[color:var(--menu-stroke)] bg-[var(--menu-surface)] p-5 shadow-lg">
                {/* Close button */}
                <button
                    aria-label={t("shell.chrome.close")}
                    className="absolute top-3 right-3 p-1 rounded hover:bg-[var(--vscode-toolbar-hoverBackground)] text-[var(--vscode-descriptionForeground)] hover:text-[var(--vscode-foreground)] cursor-pointer disabled:opacity-50"
                    disabled={isDeleting}
                    onClick={onClose}
                    type="button">
                    <X className="w-4 h-4" />
                </button>

                {/* Title row with icon */}
                <div className="flex items-center gap-2 mb-3 pr-6">
                    <AlertTriangle className="w-5 h-5 text-[var(--vscode-errorForeground)]" />
                    <h4 className="m-0">{t("shell.worktrees.delete.title")}</h4>
                </div>

                {/* Content */}
                <p className="text-sm text-[var(--vscode-descriptionForeground)] mt-0 mb-3">
                    <UiText
                        slots={
                            {
                                path: (
                                    <span className="font-semibold text-[var(--vscode-foreground)] break-all">
                                        {worktreePath}
                                    </span>
                                ),
                            } satisfies Record<keyof UiMessageArgs<"shell.worktrees.delete.description">[0], ReactNode>
                        }
                        text={t("shell.worktrees.delete.description", { path: "{path}" })}
                    />
                </p>

                <label className="flex items-center gap-2 cursor-pointer mb-3">
                    <VSCodeCheckbox
                        checked={deleteBranch}
                        onChange={(e) => setDeleteBranch((e.target as HTMLInputElement).checked)}
                    />
                    <span className="text-sm">
                        <UiText
                            slots={
                                {
                                    branch: <span className="font-semibold">{branchName}</span>,
                                } satisfies Record<keyof UiMessageArgs<"shell.worktrees.delete.alsoBranch">[0], ReactNode>
                            }
                            text={t("shell.worktrees.delete.alsoBranch", { branch: "{branch}" })}
                        />
                    </span>
                </label>

                {deleteBranch && (
                    <p className="text-sm text-[var(--vscode-inputValidation-warningForeground)] mt-0 mb-3">
                        {t("shell.worktrees.delete.warning")}
                    </p>
                )}

                {/* Buttons */}
                <div className="flex justify-end gap-2">
                    <VSCodeButton appearance="secondary" disabled={isDeleting} onClick={onClose}>
                        {t("shell.worktrees.delete.cancel")}
                    </VSCodeButton>
                    <Button className="rounded" disabled={isDeleting} onClick={handleDelete} variant="danger">
                        {isDeleting ? (
                            <>
                                <Loader2 className="w-4 h-4 mr-1 animate-spin" />
                                {t("shell.worktrees.delete.deleting")}
                            </>
                        ) : (
                            t("shell.worktrees.delete.confirm")
                        )}
                    </Button>
                </div>
            </div>
        </div>
    )
}

export default memo(DeleteWorktreeModal)

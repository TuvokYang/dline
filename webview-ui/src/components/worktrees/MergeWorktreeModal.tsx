import { NewTaskRequest } from "@shared/proto/dline/task"
import type { MergeWorktreeResult } from "@shared/proto/dline/worktree"
import { MergeWorktreeRequest } from "@shared/proto/dline/worktree"
import { VSCodeButton, VSCodeCheckbox } from "@vscode/webview-ui-toolkit/react"
import { AlertCircle, Check, GitMerge, Loader2, X } from "lucide-react"
import { memo, type ReactNode, useCallback, useState } from "react"
import type { UiMessageArgs } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { UiText } from "@/i18n/UiText"
import { TaskServiceClient, WorktreeServiceClient } from "@/services/grpc-client"

export interface MergeWorktreeSource {
    path: string
    branch: string
}

interface MergeWorktreeModalProps {
    /** Source worktree to merge into the target branch. Mount the modal to open it. */
    source: MergeWorktreeSource
    targetBranch: string
    onClose: () => void
    onMerged?: (result: MergeWorktreeResult) => void | Promise<void>
    /** Leaves the enclosing surface after a follow-up task was created. */
    onResolveTaskCreated?: () => void
}

const MergeWorktreeModal = ({ source, targetBranch, onClose, onMerged, onResolveTaskCreated }: MergeWorktreeModalProps) => {
    const { t } = useUiTranslation()
    const [isMerging, setIsMerging] = useState(false)
    const [mergeError, setMergeError] = useState<string | null>(null)
    const [mergeResult, setMergeResult] = useState<MergeWorktreeResult | null>(null)
    const [deleteAfterMerge, setDeleteAfterMerge] = useState(true)

    const handleMergeWorktree = useCallback(async () => {
        setIsMerging(true)
        setMergeError(null)
        setMergeResult(null)

        try {
            const result = await WorktreeServiceClient.mergeWorktree(
                MergeWorktreeRequest.create({
                    worktreePath: source.path,
                    targetBranch,
                    deleteAfterMerge,
                }),
            )

            setMergeResult(result)

            if (result.success) {
                await onMerged?.(result)
            } else if (!result.hasConflicts) {
                setMergeError(result.message)
            }
        } catch (err) {
            setMergeError(err instanceof Error ? err.message : t("shell.worktrees.mergeFailed"))
        } finally {
            setIsMerging(false)
        }
    }, [source.path, targetBranch, deleteAfterMerge, onMerged, t])

    const handleAskClineToResolve = useCallback(async () => {
        if (!mergeResult?.hasConflicts) return

        const conflictList = mergeResult.conflictingFiles.join(", ")
        const prompt = `I tried to merge branch '${mergeResult.sourceBranch}' into '${mergeResult.targetBranch}' but there are merge conflicts in the following files: ${conflictList}

Please help me resolve these merge conflicts, then complete the merge, and delete the worktree at: ${source.path}`

        try {
            // Create a new task with this prompt
            await TaskServiceClient.newTask(NewTaskRequest.create({ text: prompt }))
            onClose()
            onResolveTaskCreated?.()
        } catch (err) {
            setMergeError(err instanceof Error ? err.message : t("shell.worktrees.askFailed"))
        }
    }, [mergeResult, source.path, onClose, onResolveTaskCreated, t])

    return (
        <div
            className="fixed inset-0 bg-black/50 flex items-center justify-center z-50"
            onClick={(e) => {
                if (e.target === e.currentTarget && !isMerging) {
                    onClose()
                }
            }}>
            <div className="bg-[var(--vscode-editor-background)] border border-[var(--vscode-panel-border)] rounded-lg p-5 w-[450px] max-w-[90vw] relative">
                {/* Close button */}
                <button
                    aria-label={t("shell.chrome.close")}
                    className="absolute top-3 right-3 p-1 rounded hover:bg-[var(--vscode-toolbar-hoverBackground)] text-[var(--vscode-descriptionForeground)] hover:text-[var(--vscode-foreground)] cursor-pointer"
                    disabled={isMerging}
                    onClick={onClose}
                    type="button">
                    <X className="w-4 h-4" />
                </button>

                <div className="flex items-center gap-2 mb-2">
                    <GitMerge className="w-5 h-5 text-[var(--vscode-testing-iconPassed)]" />
                    <h4 className="m-0 pr-6">{t("shell.worktrees.merge.title")}</h4>
                </div>

                {/* Success state */}
                {mergeResult?.success ? (
                    <div className="flex flex-col gap-4">
                        <div className="flex items-center gap-2 p-3 rounded bg-[var(--vscode-testing-iconPassed)]/10 border border-[var(--vscode-testing-iconPassed)]">
                            <Check className="w-5 h-5 text-[var(--vscode-testing-iconPassed)]" />
                            <p className="text-sm m-0">{mergeResult.message}</p>
                        </div>
                        <div className="flex justify-end">
                            <VSCodeButton onClick={onClose}>{t("shell.worktrees.done")}</VSCodeButton>
                        </div>
                    </div>
                ) : mergeResult?.hasConflicts ? (
                    /* Conflict state */
                    <div className="flex flex-col gap-4">
                        <div className="flex items-start gap-2 p-3 rounded bg-[var(--vscode-inputValidation-warningBackground)] border border-[var(--vscode-inputValidation-warningBorder)]">
                            <AlertCircle className="w-5 h-5 flex-shrink-0 text-[var(--vscode-inputValidation-warningForeground)] mt-0.5" />
                            <div>
                                <p className="text-sm font-medium m-0 mb-1">{t("shell.worktrees.merge.conflictsTitle")}</p>
                                <p className="text-sm text-[var(--vscode-descriptionForeground)] m-0 mb-2">
                                    {t("shell.worktrees.merge.conflictsList")}
                                </p>
                                <ul className="m-0 pl-4 text-sm font-mono text-[var(--vscode-descriptionForeground)]">
                                    {mergeResult.conflictingFiles.slice(0, 3).map((file) => (
                                        <li key={file}>{file}</li>
                                    ))}
                                    {mergeResult.conflictingFiles.length > 3 && (
                                        <li className="text-[var(--vscode-descriptionForeground)]">
                                            {t("shell.worktrees.merge.more", {
                                                count: mergeResult.conflictingFiles.length - 3,
                                            })}
                                        </li>
                                    )}
                                </ul>
                            </div>
                        </div>

                        <div className="flex flex-col gap-2">
                            <VSCodeButton onClick={handleAskClineToResolve} style={{ width: "100%" }}>
                                {t("shell.worktrees.merge.askDline")}
                            </VSCodeButton>
                            <VSCodeButton appearance="secondary" onClick={onClose} style={{ width: "100%" }}>
                                {t("shell.worktrees.merge.manual")}
                            </VSCodeButton>
                        </div>
                    </div>
                ) : (
                    /* Default state - confirm merge */
                    <div className="flex flex-col gap-4">
                        <p className="text-sm text-[var(--vscode-descriptionForeground)] m-0">
                            <UiText
                                slots={
                                    {
                                        sourceBranch: (
                                            <code className="bg-[var(--vscode-textCodeBlock-background)] px-1 rounded">
                                                {source.branch}
                                            </code>
                                        ),
                                        targetBranch: (
                                            <code className="bg-[var(--vscode-textCodeBlock-background)] px-1 rounded">
                                                {targetBranch}
                                            </code>
                                        ),
                                    } satisfies Record<keyof UiMessageArgs<"shell.worktrees.merge.description">[0], ReactNode>
                                }
                                text={t("shell.worktrees.merge.description", {
                                    sourceBranch: "{sourceBranch}",
                                    targetBranch: "{targetBranch}",
                                })}
                            />
                        </p>

                        <label className="flex items-center gap-2 cursor-pointer">
                            <VSCodeCheckbox
                                checked={deleteAfterMerge}
                                onChange={(e) => setDeleteAfterMerge((e.target as HTMLInputElement).checked)}
                            />
                            <span className="text-sm">{t("shell.worktrees.merge.deleteAfter")}</span>
                        </label>

                        {mergeError && (
                            <div className="flex items-start gap-2 p-3 rounded bg-[var(--vscode-inputValidation-errorBackground)] border border-[var(--vscode-inputValidation-errorBorder)]">
                                <AlertCircle className="w-4 h-4 flex-shrink-0 text-[var(--vscode-errorForeground)] mt-0.5" />
                                <p className="text-sm text-[var(--vscode-errorForeground)] m-0">{mergeError}</p>
                            </div>
                        )}

                        <div className="flex justify-end gap-2">
                            <VSCodeButton appearance="secondary" disabled={isMerging} onClick={onClose}>
                                {t("shell.worktrees.merge.cancel")}
                            </VSCodeButton>
                            <VSCodeButton disabled={isMerging} onClick={handleMergeWorktree}>
                                {isMerging ? (
                                    <>
                                        <Loader2 className="w-4 h-4 mr-1 animate-spin" />
                                        {t("shell.worktrees.merge.merging")}
                                    </>
                                ) : (
                                    <>
                                        <GitMerge className="w-4 h-4 mr-1" />
                                        {t("shell.worktrees.merge.confirm")}
                                    </>
                                )}
                            </VSCodeButton>
                        </div>
                    </div>
                )}
            </div>
        </div>
    )
}

export default memo(MergeWorktreeModal)

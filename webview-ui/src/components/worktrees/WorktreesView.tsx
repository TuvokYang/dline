import { EmptyRequest } from "@shared/proto/dline/common"
import type { Worktree as WorktreeProto } from "@shared/proto/dline/worktree"
import { CreateWorktreeIncludeRequest, DeleteWorktreeRequest, SwitchWorktreeRequest } from "@shared/proto/dline/worktree"
import { VSCodeButton } from "@vscode/webview-ui-toolkit/react"
import { AlertCircle, Check, ExternalLink, FolderOpen, GitBranch, GitMerge, Loader2, Plus, Trash2 } from "lucide-react"
import { memo, type ReactNode, useCallback, useEffect, useState } from "react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useExtensionState } from "@/context/ExtensionStateContext"
import type { UiMessageArgs } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { UiText } from "@/i18n/UiText"
import { FileServiceClient, WorktreeServiceClient } from "@/services/grpc-client"
import { getEnvironmentColor } from "@/utils/environmentColors"
import CreateWorktreeModal from "./CreateWorktreeModal"
import DeleteWorktreeModal from "./DeleteWorktreeModal"
import MergeWorktreeModal from "./MergeWorktreeModal"

type WorktreesViewProps = {
    onDone: () => void
}

const WorktreesView = ({ onDone }: WorktreesViewProps) => {
    const { t } = useUiTranslation()
    const { environment } = useExtensionState()
    const [worktrees, setWorktrees] = useState<WorktreeProto[]>([])
    const [isLoading, setIsLoading] = useState(true)
    const [error, setError] = useState<string | null>(null)
    const [isGitRepo, setIsGitRepo] = useState(true)
    const [isMultiRoot, setIsMultiRoot] = useState(false)
    const [isSubfolder, setIsSubfolder] = useState(false)
    const [gitRootPath, setGitRootPath] = useState("")
    const [showCreateForm, setShowCreateForm] = useState(false)
    const [deleteWorktree, setDeleteWorktree] = useState<WorktreeProto | null>(null)

    // Merge worktree state
    const [mergeWorktree, setMergeWorktree] = useState<WorktreeProto | null>(null)

    // .worktreeinclude status
    const [hasWorktreeInclude, setHasWorktreeInclude] = useState(false)
    const [hasGitignore, setHasGitignore] = useState(false)
    const [gitignoreContent, setGitignoreContent] = useState("")
    const [isCreatingWorktreeInclude, setIsCreatingWorktreeInclude] = useState(false)

    // Check if a worktree is the main/primary worktree (first one, typically the original clone)
    const isMainWorktree = useCallback(
        (worktree: WorktreeProto) => {
            // The main worktree is typically the first one listed and is where .git directory lives
            // It's also usually the one that's marked as "bare" or is the original clone location
            if (worktrees.length === 0) return false
            return worktree.path === worktrees[0]?.path || worktree.isBare
        },
        [worktrees],
    )

    // Load worktrees - only updates state if data changed to prevent flickering
    const loadWorktrees = useCallback(async () => {
        try {
            const response = await WorktreeServiceClient.listWorktrees(EmptyRequest.create({}))
            // Only update state if data actually changed (prevents flickering)
            setWorktrees((prev) => {
                const newData = JSON.stringify(response.worktrees)
                const oldData = JSON.stringify(prev)
                return newData === oldData ? prev : response.worktrees
            })
            setIsGitRepo((prev) => (prev === response.isGitRepo ? prev : response.isGitRepo))
            setIsMultiRoot((prev) => (prev === response.isMultiRoot ? prev : response.isMultiRoot))
            setIsSubfolder((prev) => (prev === response.isSubfolder ? prev : response.isSubfolder))
            setGitRootPath((prev) => (prev === response.gitRootPath ? prev : response.gitRootPath))
            setError((prev) => (response.error ? response.error : prev === null ? null : prev))
        } catch (err) {
            // A service message is a raw diagnostic; the fallback is product copy.
            setError(err instanceof Error ? err.message : t("shell.worktrees.loadFailed"))
        } finally {
            setIsLoading(false)
        }
    }, [t])

    // Load .worktreeinclude status
    const loadWorktreeIncludeStatus = useCallback(async () => {
        try {
            const status = await WorktreeServiceClient.getWorktreeIncludeStatus(EmptyRequest.create({}))
            setHasWorktreeInclude(status.exists)
            setHasGitignore(status.hasGitignore)
            setGitignoreContent(status.gitignoreContent)
        } catch (err) {
            console.error("Failed to load worktree include status:", err)
        }
    }, [])

    // Create .worktreeinclude file and open it in editor
    const handleCreateWorktreeInclude = useCallback(async () => {
        setIsCreatingWorktreeInclude(true)
        try {
            const result = await WorktreeServiceClient.createWorktreeInclude(
                CreateWorktreeIncludeRequest.create({
                    content: gitignoreContent,
                }),
            )
            if (result.success) {
                setHasWorktreeInclude(true)
                // Open the file in the editor
                await FileServiceClient.openFileRelativePath({ value: ".worktreeinclude" })
            } else {
                setError(result.message)
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : t("shell.worktrees.createIncludeFailed"))
        } finally {
            setIsCreatingWorktreeInclude(false)
        }
    }, [gitignoreContent, t])

    // Initial load
    useEffect(() => {
        loadWorktrees()
        loadWorktreeIncludeStatus()
    }, [loadWorktrees, loadWorktreeIncludeStatus])

    // Poll for updates every 3 seconds while the view is open
    useEffect(() => {
        const interval = setInterval(loadWorktrees, 3000)
        return () => clearInterval(interval)
    }, [loadWorktrees])

    const handleDeleteWorktree = useCallback(
        async (path: string, deleteBranch: boolean, branchName: string) => {
            try {
                const result = await WorktreeServiceClient.deleteWorktree(
                    DeleteWorktreeRequest.create({
                        path,
                        force: false,
                        deleteBranch,
                        branchName,
                    }),
                )

                if (!result.success) {
                    setError(result.message)
                } else {
                    await loadWorktrees()
                }
            } catch (err) {
                setError(err instanceof Error ? err.message : t("shell.worktrees.deleteFailed"))
            }
        },
        [loadWorktrees, t],
    )

    const handleSwitchWorktree = useCallback(async (path: string, newWindow: boolean) => {
        try {
            await WorktreeServiceClient.switchWorktree(
                SwitchWorktreeRequest.create({
                    path,
                    newWindow,
                }),
            )
        } catch (err) {
            console.error("Failed to switch worktree:", err)
        }
    }, [])

    // Get the main branch name (first worktree's branch, usually main/master)
    const getMainBranch = useCallback(() => {
        if (worktrees.length === 0) return "main"
        return worktrees[0]?.branch || "main"
    }, [worktrees])

    // Open merge modal for a worktree
    const openMergeModal = useCallback((worktree: WorktreeProto) => {
        setMergeWorktree(worktree)
    }, [])

    // Close merge modal
    const closeMergeModal = useCallback(() => {
        setMergeWorktree(null)
    }, [])

    return (
        <div className="fixed inset-0 flex flex-col overflow-hidden">
            {/* Sticky Header with title and Done button */}
            <div className="flex-none flex justify-between items-center px-5 py-3 border-b border-[var(--vscode-panel-border)]">
                <h3 className="m-0" style={{ color: getEnvironmentColor(environment) }}>
                    {t("shell.worktrees.title")}
                </h3>
                <VSCodeButton onClick={onDone}>{t("shell.worktrees.done")}</VSCodeButton>
            </div>

            {/* Scrollable Content */}
            <div className="flex-1 overflow-y-auto p-5">
                {/* Description */}
                <p className="text-sm text-[var(--vscode-descriptionForeground)] m-0 mb-4">
                    {t("shell.worktrees.description")}{" "}
                    <a
                        className="text-[var(--vscode-textLink-foreground)] hover:text-[var(--vscode-textLink-activeForeground)]"
                        href="https://docs.dline.cc/features/worktrees/"
                        rel="noopener noreferrer"
                        style={{ fontSize: "inherit" }}
                        target="_blank">
                        {t("shell.worktrees.learnMore")}
                    </a>
                </p>

                {/* .worktreeinclude status */}
                {isGitRepo && !isMultiRoot && !isSubfolder && (
                    <div
                        className="p-3 rounded-md"
                        style={{
                            border: "1px solid var(--vscode-widget-border)",
                            backgroundColor: "var(--vscode-list-hoverBackground)",
                        }}>
                        {hasWorktreeInclude ? (
                            <p className="text-sm text-[var(--vscode-testing-iconPassed)] m-0">
                                <Check className="w-4 h-4 inline-block align-text-bottom mr-1" />
                                {t("shell.worktrees.include.detected")}{" "}
                                <a
                                    className="text-[var(--vscode-textLink-foreground)] hover:text-[var(--vscode-textLink-activeForeground)]"
                                    href="https://docs.dline.cc/features/worktrees/#worktreeinclude"
                                    rel="noopener noreferrer"
                                    style={{ fontSize: "inherit" }}
                                    target="_blank">
                                    {t("shell.worktrees.learnMore")}
                                </a>
                            </p>
                        ) : (
                            <div className="flex flex-col gap-2">
                                <p className="text-sm text-[var(--vscode-descriptionForeground)] m-0">
                                    <UiText
                                        slots={
                                            {
                                                label: <strong>{t("shell.worktrees.include.tipLabel")}</strong>,
                                                includeFile: (
                                                    <code className="bg-[var(--vscode-textCodeBlock-background)] px-1 rounded">
                                                        .worktreeinclude
                                                    </code>
                                                ),
                                                exampleDirectory: (
                                                    <code className="bg-[var(--vscode-textCodeBlock-background)] px-1 rounded">
                                                        node_modules/
                                                    </code>
                                                ),
                                            } satisfies Record<keyof UiMessageArgs<"shell.worktrees.include.tip">[0], ReactNode>
                                        }
                                        text={t("shell.worktrees.include.tip", {
                                            label: "{label}",
                                            includeFile: "{includeFile}",
                                            exampleDirectory: "{exampleDirectory}",
                                        })}
                                    />{" "}
                                    <a
                                        className="text-[var(--vscode-textLink-foreground)] hover:text-[var(--vscode-textLink-activeForeground)]"
                                        href="https://docs.dline.cc/features/worktrees/#worktreeinclude"
                                        rel="noopener noreferrer"
                                        style={{ fontSize: "inherit" }}
                                        target="_blank">
                                        {t("shell.worktrees.learnMore")}
                                    </a>
                                </p>
                                {hasGitignore && (
                                    <VSCodeButton
                                        appearance="secondary"
                                        disabled={isCreatingWorktreeInclude}
                                        onClick={handleCreateWorktreeInclude}>
                                        {isCreatingWorktreeInclude ? (
                                            <>
                                                <Loader2 className="w-3 h-3 mr-1 animate-spin" />
                                                {t("shell.worktrees.include.creating")}
                                            </>
                                        ) : (
                                            t("shell.worktrees.include.createFromGitignore")
                                        )}
                                    </VSCodeButton>
                                )}
                            </div>
                        )}
                    </div>
                )}

                {/* Loading/Error States */}
                {isLoading ? (
                    <div className="flex items-center justify-center min-h-32 py-8">
                        <Loader2 className="w-6 h-6 animate-spin text-[var(--vscode-descriptionForeground)]" />
                        <span className="ml-2 text-[var(--vscode-descriptionForeground)]">{t("shell.worktrees.loading")}</span>
                    </div>
                ) : isMultiRoot ? (
                    <div className="flex flex-col items-center justify-center min-h-32 py-8 text-center">
                        <AlertCircle className="w-8 h-8 text-[var(--vscode-inputValidation-warningForeground)] mb-2 shrink-0" />
                        <p className="text-[var(--vscode-foreground)] font-medium mb-1">{t("shell.worktrees.multiRoot.title")}</p>
                        <p className="text-[var(--vscode-descriptionForeground)] text-sm">
                            {t("shell.worktrees.multiRoot.description")}
                        </p>
                    </div>
                ) : isSubfolder ? (
                    <div className="flex flex-col items-center justify-center min-h-32 py-8 text-center">
                        <AlertCircle className="w-8 h-8 text-[var(--vscode-inputValidation-warningForeground)] mb-2 shrink-0" />
                        <p className="text-[var(--vscode-foreground)] font-medium mb-1">{t("shell.worktrees.subfolder.title")}</p>
                        <p className="text-[var(--vscode-descriptionForeground)] text-sm">
                            {t("shell.worktrees.subfolder.description")}
                        </p>
                        <code className="mt-2 px-2 py-1 bg-[var(--vscode-textCodeBlock-background)] rounded text-sm break-all">
                            {gitRootPath}
                        </code>
                    </div>
                ) : !isGitRepo ? (
                    <div className="flex flex-col items-center justify-center min-h-32 py-8 text-center">
                        <AlertCircle className="w-8 h-8 text-[var(--vscode-descriptionForeground)] mb-2 shrink-0" />
                        <p className="text-[var(--vscode-descriptionForeground)]">{t("shell.worktrees.notGitRepo")}</p>
                    </div>
                ) : error ? (
                    <div className="flex flex-col items-center justify-center min-h-32 py-8 text-center">
                        <AlertCircle className="w-8 h-8 text-[var(--vscode-errorForeground)] mb-2 shrink-0" />
                        <p className="text-[var(--vscode-errorForeground)]">{error}</p>
                        <VSCodeButton appearance="secondary" className="mt-3" onClick={loadWorktrees}>
                            {t("shell.worktrees.retry")}
                        </VSCodeButton>
                    </div>
                ) : worktrees.length === 0 ? (
                    <div className="flex flex-col items-center justify-center min-h-32 py-8 text-center">
                        <GitBranch className="w-8 h-8 text-[var(--vscode-descriptionForeground)] mb-2 shrink-0" />
                        <p className="text-[var(--vscode-descriptionForeground)]">{t("shell.worktrees.empty")}</p>
                    </div>
                ) : (
                    <>
                        {/* Worktrees List - current worktree first, then others */}
                        <div className="mt-4 flex flex-col gap-2">
                            {worktrees.map((worktree) => (
                                <div
                                    className={`p-4 rounded border ${
                                        worktree.isCurrent
                                            ? "border-[var(--vscode-focusBorder)] bg-[var(--vscode-list-activeSelectionBackground)]"
                                            : "border-[var(--vscode-panel-border)]"
                                    }`}
                                    key={worktree.path}>
                                    {/* Branch name, badges, and action buttons - wraps on small screens */}
                                    <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                                        {/* Left side: branch name and badges */}
                                        <div className="flex flex-wrap items-center gap-2">
                                            <div className="flex items-center gap-2">
                                                <GitBranch className="w-4 h-4 flex-shrink-0 text-[var(--vscode-button-background)]" />
                                                <span className="font-medium break-all">
                                                    {worktree.branch ||
                                                        (worktree.isDetached
                                                            ? t("shell.worktrees.branchDetached")
                                                            : t("shell.worktrees.branchUnknown"))}
                                                </span>
                                            </div>
                                            {isMainWorktree(worktree) && (
                                                <Tooltip>
                                                    <TooltipTrigger asChild>
                                                        <span className="text-xs px-1.5 py-0.5 rounded bg-[var(--vscode-badge-background)] text-[var(--vscode-badge-foreground)] cursor-help">
                                                            {t("shell.worktrees.badge.primary")}
                                                        </span>
                                                    </TooltipTrigger>
                                                    <TooltipContent side="bottom">
                                                        {t("shell.worktrees.badge.primaryHelp")}
                                                    </TooltipContent>
                                                </Tooltip>
                                            )}
                                            {worktree.isCurrent && (
                                                <Tooltip>
                                                    <TooltipTrigger asChild>
                                                        <span className="text-xs px-1.5 py-0.5 rounded bg-[var(--vscode-button-background)] text-[var(--vscode-button-foreground)] cursor-help">
                                                            {t("shell.worktrees.badge.current")}
                                                        </span>
                                                    </TooltipTrigger>
                                                    <TooltipContent side="bottom">
                                                        {t("shell.worktrees.badge.currentHelp")}
                                                    </TooltipContent>
                                                </Tooltip>
                                            )}
                                            {worktree.isLocked && (
                                                <span className="text-xs px-1.5 py-0.5 rounded bg-[var(--vscode-inputValidation-warningBackground)] text-[var(--vscode-inputValidation-warningForeground)]">
                                                    {t("shell.worktrees.badge.locked")}
                                                </span>
                                            )}
                                        </div>
                                        {/* Right side: action buttons */}
                                        <div className="flex items-center gap-1">
                                            {!worktree.isCurrent && (
                                                <>
                                                    <Tooltip>
                                                        <TooltipTrigger asChild>
                                                            <VSCodeButton
                                                                appearance="icon"
                                                                aria-label={t("shell.worktrees.action.openCurrent")}
                                                                onClick={() => handleSwitchWorktree(worktree.path, false)}>
                                                                <FolderOpen className="w-4 h-4" />
                                                            </VSCodeButton>
                                                        </TooltipTrigger>
                                                        <TooltipContent side="bottom">
                                                            {t("shell.worktrees.action.openCurrent")}
                                                        </TooltipContent>
                                                    </Tooltip>
                                                    <Tooltip>
                                                        <TooltipTrigger asChild>
                                                            <VSCodeButton
                                                                appearance="icon"
                                                                aria-label={t("shell.worktrees.action.openNew")}
                                                                onClick={() => handleSwitchWorktree(worktree.path, true)}>
                                                                <ExternalLink className="w-4 h-4" />
                                                            </VSCodeButton>
                                                        </TooltipTrigger>
                                                        <TooltipContent side="bottom">
                                                            {t("shell.worktrees.action.openNew")}
                                                        </TooltipContent>
                                                    </Tooltip>
                                                </>
                                            )}
                                            {!worktree.isCurrent && !isMainWorktree(worktree) && (
                                                <>
                                                    <Tooltip>
                                                        <TooltipTrigger asChild>
                                                            <VSCodeButton
                                                                appearance="icon"
                                                                aria-label={t("shell.worktrees.action.mergeInto", {
                                                                    branch: getMainBranch(),
                                                                })}
                                                                onClick={() => openMergeModal(worktree)}>
                                                                <GitMerge className="w-4 h-4 text-[var(--vscode-testing-iconPassed)]" />
                                                            </VSCodeButton>
                                                        </TooltipTrigger>
                                                        <TooltipContent side="bottom">
                                                            {t("shell.worktrees.action.mergeInto", { branch: getMainBranch() })}
                                                        </TooltipContent>
                                                    </Tooltip>
                                                    <Tooltip>
                                                        <TooltipTrigger asChild>
                                                            <VSCodeButton
                                                                appearance="icon"
                                                                aria-label={t("shell.worktrees.action.delete")}
                                                                onClick={() => setDeleteWorktree(worktree)}>
                                                                <Trash2 className="w-4 h-4 text-[var(--vscode-errorForeground)]" />
                                                            </VSCodeButton>
                                                        </TooltipTrigger>
                                                        <TooltipContent side="bottom">
                                                            {t("shell.worktrees.action.delete")}
                                                        </TooltipContent>
                                                    </Tooltip>
                                                </>
                                            )}
                                        </div>
                                    </div>
                                    {/* Path */}
                                    <p className="text-sm text-[var(--vscode-descriptionForeground)] m-0 break-all">
                                        {worktree.path}
                                    </p>
                                </div>
                            ))}
                        </div>
                    </>
                )}
            </div>

            {/* Fixed Bottom - New Worktree Button */}
            {isGitRepo && !isMultiRoot && !isSubfolder && (
                <div
                    className="flex-none px-5 py-3"
                    style={{
                        borderTop: "1px solid var(--vscode-panel-border)",
                    }}>
                    <VSCodeButton disabled={isLoading} onClick={() => setShowCreateForm(true)} style={{ width: "100%" }}>
                        <Plus className="w-4 h-4 mr-1" />
                        {t("shell.worktrees.action.new")}
                    </VSCodeButton>
                </div>
            )}

            {/* Create Worktree Modal */}
            <CreateWorktreeModal onClose={() => setShowCreateForm(false)} onSuccess={loadWorktrees} open={showCreateForm} />

            {/* Delete Worktree Modal */}
            <DeleteWorktreeModal
                branchName={deleteWorktree?.branch || ""}
                onClose={() => setDeleteWorktree(null)}
                onConfirm={(deleteBranch) =>
                    handleDeleteWorktree(deleteWorktree?.path ?? "", deleteBranch, deleteWorktree?.branch ?? "")
                }
                open={!!deleteWorktree}
                worktreePath={deleteWorktree?.path || ""}
            />

            {/* Merge Worktree Modal */}
            {mergeWorktree && (
                <MergeWorktreeModal
                    onClose={closeMergeModal}
                    onMerged={loadWorktrees}
                    onResolveTaskCreated={onDone}
                    source={{ path: mergeWorktree.path, branch: mergeWorktree.branch }}
                    targetBranch={getMainBranch()}
                />
            )}
        </div>
    )
}

export default memo(WorktreesView)

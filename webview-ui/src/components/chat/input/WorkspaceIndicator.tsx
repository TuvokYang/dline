import type { ExtensionState } from "@shared/ExtensionMessage"
import type { WorkspaceLocation, WorktreeLocation } from "@shared/multi-root/types"
import { Folder, GitBranch, type LucideIcon } from "lucide-react"
import { useCallback, useState } from "react"
import { Popover } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import MergeActionButton from "@/components/worktrees/MergeActionButton"
import MergeWorktreeModal from "@/components/worktrees/MergeWorktreeModal"
import { useWorktreeList } from "@/components/worktrees/worktreeList"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { WorktreeServiceClient } from "@/services/grpc-client"
import { ComposerMenu, ComposerMenuTitle } from "./ComposerMenu"
import { ComposerMenuButton } from "./ComposerMenuButton"

interface WorkspaceProps {
    roots: readonly WorkspaceLocation[]
    primary: number
    worktreesEnabled?: ExtensionState["worktreesEnabled"]
    directory?: ExtensionState["commandDirectory"]
    onManageWorktrees?: () => void
}

type DirectoryTarget = { taskId: string; taskInstanceId: string }

/** Commit one directory choice for the task opening; the list itself never uses this RPC. */
async function requestDirectory(directory: DirectoryTarget, rootPath: string, selectPath: string) {
    const { taskId, taskInstanceId } = directory
    const result = await WorktreeServiceClient.commandDirectory({
        metadata: undefined,
        taskId,
        taskInstanceId,
        rootPath,
        selectPath,
    })
    if (result.error) throw new Error(result.error)
}

function folderName(root: WorkspaceLocation): string {
    return root.name || root.path.split(/[\\/]/).filter(Boolean).at(-1) || root.path
}

interface MenuProps<T extends { path: string }> {
    label: string
    icon: LucideIcon
    testId: string
    value: T
    choices: readonly T[]
    name: (entry: T) => string
    select: (path: string) => unknown
    /** Shows the loading status while the first list answer is pending. */
    loading?: boolean
    /** Reports a failed list load while the current choices stay usable. */
    error?: string
    /** Tells the owner when the menu opens or closes so polling runs only while open. */
    onOpenChange?: (open: boolean) => void
    description?: string
    /** Label for an entry's merge action; absent when the entry cannot be merged into `value`. */
    mergeLabel?: (entry: T) => string | undefined
    onMerge?: (entry: T) => void
    manageLabel?: string
    onManage?: () => void
}

function LocationMenu<T extends { path: string }>(props: MenuProps<T>) {
    const {
        label,
        icon: Icon,
        testId,
        value,
        choices,
        name,
        select,
        loading = false,
        error,
        onOpenChange,
        description,
        mergeLabel,
        onMerge,
        manageLabel,
        onManage,
    } = props
    const { t } = useUiTranslation()
    const [open, setOpen] = useState(false)
    const [status, setStatus] = useState<"saving" | "failed">()
    const message = status ?? (loading ? "loading" : error ? "failed" : undefined)
    const busy = loading || status === "saving"
    const changeOpen = (next: boolean) => {
        setOpen(next)
        setStatus(undefined)
        onOpenChange?.(next)
    }
    const choose = async (path: string) => {
        if (status === "saving") return
        setStatus("saving")
        try {
            await select(path)
            changeOpen(false)
        } catch {
            setStatus("failed")
        }
    }
    const merge = (entry: T) => {
        changeOpen(false)
        onMerge?.(entry)
    }
    const manage = () => {
        changeOpen(false)
        onManage?.()
    }
    return (
        <Popover onOpenChange={changeOpen} open={open}>
            <ComposerMenuButton
                heading={label}
                icon={Icon}
                label={`${label}: ${name(value)}`}
                open={open}
                testId={testId}
                text={name(value)}>
                {name(value) !== value.path && <span>{name(value)}</span>}
                <span className="break-all font-mono text-description">{value.path}</span>
                {description && <span className="text-description">{description}</span>}
            </ComposerMenuButton>
            <ComposerMenu aria-label={label} className="w-[320px] break-all">
                <ComposerMenuTitle>{label}</ComposerMenuTitle>
                {message && (
                    <div className="px-3 py-1" role={message === "saving" || message === "loading" ? "status" : "alert"}>
                        {t(`chatInput.location.${message}`)}
                    </div>
                )}
                {choices.length > 1 || choices[0]?.path !== value.path ? (
                    choices.map((entry) => {
                        const mergeText = mergeLabel?.(entry)
                        return (
                            <div className="flex items-center gap-0.5" key={entry.path}>
                                <button
                                    aria-pressed={entry.path === value.path}
                                    className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 border-0 bg-transparent px-3 py-2 text-left text-xs text-foreground hover:bg-list-hover aria-pressed:bg-foreground/10"
                                    disabled={busy}
                                    onClick={() => void choose(entry.path)}
                                    type="button">
                                    <span>{name(entry)}</span>
                                    {name(entry) !== entry.path && (
                                        <span className="font-mono text-description">{entry.path}</span>
                                    )}
                                </button>
                                {mergeText && onMerge && (
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <MergeActionButton
                                                className="mr-1"
                                                disabled={busy}
                                                label={mergeText}
                                                onClick={() => merge(entry)}
                                            />
                                        </TooltipTrigger>
                                        {/* The composer menu is a z-[2000] portal; keep this label above it. */}
                                        <TooltipContent className="z-[2100]" side="left">
                                            {mergeText}
                                        </TooltipContent>
                                    </Tooltip>
                                )}
                            </div>
                        )
                    })
                ) : (
                    <div className="px-3 py-2">
                        <div className="font-medium">{name(value)}</div>
                        <div className="select-text font-mono">{value.path}</div>
                    </div>
                )}
                {description && <div className="select-text px-3 py-2 text-description">{description}</div>}
                {manageLabel && onManage && (
                    <div className="border-t" style={{ borderColor: "var(--vscode-dropdown-border)" }}>
                        <button
                            className="flex w-full cursor-pointer items-center gap-1.5 border-0 bg-transparent px-3 py-2 text-left text-xs text-foreground hover:bg-list-hover"
                            onClick={manage}
                            type="button">
                            <GitBranch className="size-3.5 shrink-0 text-description" />
                            {manageLabel}
                        </button>
                    </div>
                )}
            </ComposerMenu>
        </Popover>
    )
}

function WorktreeDetails({
    root,
    current,
    directory,
    onManageWorktrees,
}: {
    root: WorkspaceLocation
    current: WorktreeLocation
    directory?: WorkspaceProps["directory"]
    onManageWorktrees?: () => void
}) {
    const { t } = useUiTranslation()
    const [cwd, setCwd] = useState(current.path)
    const [open, setOpen] = useState(false)
    const [mergeSource, setMergeSource] = useState<WorktreeLocation | null>(null)
    const list = useWorktreeList({
        rootPath: root.path,
        active: open,
        loadFailedMessage: t("shell.worktrees.loadFailed"),
    })
    const listed = list.entries?.filter((entry) => !entry.isBare)
    const listedCurrent = listed?.find((entry) => entry.isCurrent)
    const browsed = listed?.find((entry) => entry.path === cwd)
    const tree = directory?.worktree ?? browsed ?? listedCurrent ?? current
    const choices = listed && listed.length > 0 ? listed : [current]
    const name = (entry: WorktreeLocation) =>
        entry.branch || `${t("chatInput.welcome.detached")} ${entry.commit?.slice(0, 8) ?? ""}`.trim()
    const targetBranch = tree.branch
    const mergeLabel = (entry: WorktreeLocation) =>
        targetBranch && entry.path !== tree.path && entry.branch
            ? t("shell.worktrees.action.mergeInto", { branch: targetBranch })
            : undefined
    // The repository's own worktree stands for the workspace folder; selecting it clears the override.
    const currentPath = listedCurrent?.path ?? current.path
    const select = useCallback(
        (path: string) => {
            if (!directory) return setCwd(path)
            return requestDirectory(directory, root.path, path === currentPath ? root.path : path)
        },
        [directory, root.path, currentPath],
    )
    return (
        <>
            <LocationMenu
                choices={choices}
                error={list.error}
                icon={GitBranch}
                label={t("chatInput.location.worktree")}
                loading={list.loading}
                manageLabel={onManageWorktrees ? t("chatInput.location.manage") : undefined}
                mergeLabel={targetBranch ? mergeLabel : undefined}
                name={name}
                onManage={onManageWorktrees}
                onMerge={setMergeSource}
                onOpenChange={setOpen}
                select={select}
                testId="worktree-indicator"
                value={tree}
            />
            {mergeSource?.branch && targetBranch && (
                <MergeWorktreeModal
                    key={mergeSource.path}
                    onClose={() => setMergeSource(null)}
                    onMerged={() => void list.refresh()}
                    rootPath={root.path}
                    source={{ path: mergeSource.path, branch: mergeSource.branch }}
                    targetBranch={targetBranch}
                />
            )}
        </>
    )
}

/** A writable opening displays only host-confirmed values. Without one the picker is a local inspector. */
export function WorkspaceIndicator({ roots, primary, worktreesEnabled, directory, onManageWorktrees }: WorkspaceProps) {
    const { t } = useUiTranslation()
    const [selected, select] = useState<string>()
    const root = roots.find((entry) => entry.path === (directory?.rootPath ?? selected)) ?? roots[primary] ?? roots[0]
    const tree =
        worktreesEnabled?.user &&
        worktreesEnabled.featureFlag &&
        (root?.worktree ?? (directory?.worktree && root ? { path: root.path, branch: folderName(root) } : undefined))
    if (!root || (roots.length < 2 && !tree)) return null
    const label = (entry: WorkspaceLocation) => {
        const name = folderName(entry)
        return roots.some((other) => other.path !== entry.path && folderName(other) === name) ? entry.path : name
    }
    return (
        <div className="flex min-w-0 items-center gap-1" data-testid="workspace-indicator">
            {roots.length > 1 && (
                <LocationMenu
                    choices={roots}
                    description={directory ? t("chatInput.location.scope") : undefined}
                    icon={Folder}
                    label={t("chatInput.location.workspace")}
                    name={label}
                    select={(path) => (directory ? requestDirectory(directory, path, path) : select(path))}
                    testId="workspace-picker"
                    value={root}
                />
            )}
            {tree && (
                <WorktreeDetails
                    current={tree}
                    directory={directory}
                    key={root.path}
                    onManageWorktrees={onManageWorktrees}
                    root={root}
                />
            )}
        </div>
    )
}

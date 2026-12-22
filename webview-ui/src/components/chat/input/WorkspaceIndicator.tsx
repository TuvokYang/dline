import type { ExtensionState } from "@shared/ExtensionMessage"
import type { WorkspaceLocation, WorktreeLocation } from "@shared/multi-root/types"
import { Folder, GitBranch, GitMerge, type LucideIcon } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Popover } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import MergeWorktreeModal from "@/components/worktrees/MergeWorktreeModal"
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

async function requestDirectory(directory: DirectoryTarget, rootPath: string, selectPath?: string) {
    const { taskId, taskInstanceId } = directory
    const result = await WorktreeServiceClient.commandDirectory({
        metadata: undefined,
        taskId,
        taskInstanceId,
        rootPath,
        selectPath,
    })
    if (result.error) throw new Error(result.error)
    return result.linked.map(({ path, branch, commitHash }) => ({ path, branch, commit: commitHash }))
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
    select: (path: string) => void | Promise<unknown>
    load?: () => Promise<readonly T[]>
    description?: string
    /** Label for an entry's merge action; absent when the entry cannot be merged into `value`. */
    mergeLabel?: (entry: T) => string | undefined
    onMerge?: (entry: T) => void
    manageLabel?: string
    onManage?: () => void
    /** Refreshes the loaded list when a merge or another action changed it. */
    refreshKey?: number
}

function LocationMenu<T extends { path: string }>(props: MenuProps<T>) {
    const {
        label,
        icon: Icon,
        testId,
        value,
        name,
        select,
        description,
        load,
        mergeLabel,
        onMerge,
        manageLabel,
        onManage,
        refreshKey,
    } = props
    const { t } = useUiTranslation()
    const [open, setOpen] = useState(false)
    const [loaded, setLoaded] = useState<readonly T[]>()
    const [status, setStatus] = useState<"saving" | "failed">()
    const [loading, setLoading] = useState(false)
    const generation = useRef(0)
    const choices = loaded ?? props.choices

    // Warm the list before the menu opens, so its entries no longer wait for Git on open.
    useEffect(() => {
        if (!load) return
        const request = ++generation.current
        setLoading(true)
        void load()
            .then((entries) => {
                if (generation.current === request) setLoaded(entries)
            })
            .catch(() => {
                // Opening the menu retries and reports the failure there.
            })
            .finally(() => {
                if (generation.current === request) setLoading(false)
            })
        return () => {
            generation.current++
        }
    }, [load, refreshKey])

    const changeOpen = async (next: boolean) => {
        const request = ++generation.current
        setOpen(next)
        setStatus(undefined)
        if (!next || !load) return
        if (loaded) {
            // Refresh quietly; keep the cached list usable while Git runs.
            try {
                const entries = await load()
                if (generation.current === request) setLoaded(entries)
            } catch {
                // Keep showing the cached list; a later open retries.
            }
            return
        }
        setLoading(true)
        try {
            const entries = await load()
            if (generation.current !== request) return
            setLoaded(entries)
        } catch {
            if (generation.current === request) setStatus("failed")
        } finally {
            if (generation.current === request) setLoading(false)
        }
    }
    const choose = async (path: string) => {
        const request = ++generation.current
        setStatus("saving")
        try {
            await select(path)
            if (generation.current === request) await changeOpen(false)
        } catch {
            if (generation.current === request) setStatus("failed")
        }
    }
    const merge = (entry: T) => {
        setOpen(false)
        setStatus(undefined)
        onMerge?.(entry)
    }
    const manage = () => {
        setOpen(false)
        setStatus(undefined)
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
                {(loading || status) && (
                    <div className="px-3 py-1" role={status === "failed" ? "alert" : "status"}>
                        {t(`chatInput.location.${status ?? "loading"}`)}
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
                                    disabled={status === "saving" || loading}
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
                                            <button
                                                aria-label={mergeText}
                                                className="mr-1 flex size-7 shrink-0 cursor-pointer items-center justify-center rounded border-0 bg-transparent text-[var(--vscode-testing-iconPassed)] hover:bg-list-hover disabled:opacity-50"
                                                disabled={status === "saving" || loading}
                                                onClick={() => merge(entry)}
                                                type="button">
                                                <GitMerge className="size-4" />
                                            </button>
                                        </TooltipTrigger>
                                        <TooltipContent side="left">{mergeText}</TooltipContent>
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
    const [mergeSource, setMergeSource] = useState<WorktreeLocation | null>(null)
    const [revision, setRevision] = useState(0)
    const linked = root.linkedWorktrees ?? []
    const tree = directory?.worktree ?? linked.find((entry) => entry.path === cwd) ?? current
    const taskId = directory?.taskId
    const taskInstanceId = directory?.taskInstanceId
    const rootPath = root.path
    const currentPath = current.path
    const currentBranch = current.branch
    const currentCommit = current.commit
    const load = useMemo(
        () =>
            taskId && taskInstanceId
                ? async () => {
                      const entries = await requestDirectory({ taskId, taskInstanceId }, rootPath)
                      return [{ path: currentPath, branch: currentBranch, commit: currentCommit }, ...entries]
                  }
                : undefined,
        [taskId, taskInstanceId, rootPath, currentPath, currentBranch, currentCommit],
    )
    const name = (entry: WorktreeLocation) =>
        entry.branch || `${t("chatInput.welcome.detached")} ${entry.commit?.slice(0, 8) ?? ""}`.trim()
    const targetBranch = tree.branch
    const mergeLabel = (entry: WorktreeLocation) =>
        targetBranch && entry.path !== tree.path && entry.branch
            ? t("shell.worktrees.action.mergeInto", { branch: targetBranch })
            : undefined
    const select = useCallback(
        (path: string) =>
            taskId && taskInstanceId
                ? requestDirectory({ taskId, taskInstanceId }, rootPath, path === currentPath ? rootPath : path)
                : setCwd(path),
        [taskId, taskInstanceId, rootPath, currentPath],
    )
    const handleMerged = useCallback(() => {
        setRevision((value) => value + 1)
    }, [])
    return (
        <>
            <LocationMenu
                choices={[current, ...linked]}
                icon={GitBranch}
                label={t("chatInput.location.worktree")}
                load={load}
                manageLabel={onManageWorktrees ? t("chatInput.location.manage") : undefined}
                mergeLabel={targetBranch ? mergeLabel : undefined}
                name={name}
                onManage={onManageWorktrees}
                onMerge={setMergeSource}
                refreshKey={revision}
                select={select}
                testId="worktree-indicator"
                value={tree}
            />
            {mergeSource?.branch && targetBranch && (
                <MergeWorktreeModal
                    key={mergeSource.path}
                    onClose={() => setMergeSource(null)}
                    onMerged={handleMerged}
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
                    description={directory || root.linkedWorktrees ? t("chatInput.location.scope") : undefined}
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

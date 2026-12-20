import type { ExtensionState } from "@shared/ExtensionMessage"
import type { WorkspaceLocation, WorktreeLocation } from "@shared/multi-root/types"
import { Folder, GitBranch, type LucideIcon } from "lucide-react"
import { useRef, useState } from "react"
import { Popover } from "@/components/ui/popover"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { WorktreeServiceClient } from "@/services/grpc-client"
import { ComposerMenu, ComposerMenuTitle } from "./ComposerMenu"
import { ComposerMenuButton } from "./ComposerMenuButton"

interface WorkspaceProps {
    roots: readonly WorkspaceLocation[]
    primary: number
    worktreesEnabled?: ExtensionState["worktreesEnabled"]
    directory?: ExtensionState["commandDirectory"]
}

async function requestDirectory(directory: NonNullable<WorkspaceProps["directory"]>, rootPath: string, selectPath?: string) {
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
}

function LocationMenu<T extends { path: string }>(props: MenuProps<T>) {
    const { label, icon: Icon, testId, value, name, select, description, load } = props
    const { t } = useUiTranslation()
    const [open, setOpen] = useState(false)
    const [loaded, setLoaded] = useState<readonly T[]>()
    const [status, setStatus] = useState<"loading" | "saving" | "failed">()
    const generation = useRef(0)
    const choices = loaded ?? props.choices
    const changeOpen = async (next: boolean) => {
        const request = ++generation.current
        setOpen(next)
        setLoaded(undefined)
        setStatus(undefined)
        if (!next || !load) return
        setStatus("loading")
        try {
            const entries = await load()
            if (generation.current !== request) return
            setLoaded(entries)
            setStatus(undefined)
        } catch {
            if (generation.current === request) setStatus("failed")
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
                {status && (
                    <div className="px-3 py-1" role={status === "failed" ? "alert" : "status"}>
                        {t(`chatInput.location.${status}`)}
                    </div>
                )}
                {choices.length > 1 || choices[0]?.path !== value.path ? (
                    choices.map((entry) => (
                        <button
                            aria-pressed={entry.path === value.path}
                            className="flex w-full cursor-pointer flex-col gap-0.5 border-0 bg-transparent px-3 py-2 text-left text-xs text-foreground hover:bg-list-hover aria-pressed:bg-foreground/10"
                            disabled={status === "saving" || status === "loading"}
                            key={entry.path}
                            onClick={() => void choose(entry.path)}
                            type="button">
                            <span>{name(entry)}</span>
                            {name(entry) !== entry.path && <span className="font-mono text-description">{entry.path}</span>}
                        </button>
                    ))
                ) : (
                    <div className="px-3 py-2">
                        <div className="font-medium">{name(value)}</div>
                        <div className="select-text font-mono">{value.path}</div>
                    </div>
                )}
                {description && <div className="select-text px-3 py-2 text-description">{description}</div>}
            </ComposerMenu>
        </Popover>
    )
}

function WorktreeDetails({
    root,
    current,
    directory,
}: {
    root: WorkspaceLocation
    current: WorktreeLocation
    directory?: WorkspaceProps["directory"]
}) {
    const { t } = useUiTranslation()
    const [cwd, setCwd] = useState(current.path)
    const linked = root.linkedWorktrees ?? []
    const tree = directory?.worktree ?? linked.find((entry) => entry.path === cwd) ?? current
    const load = directory ? async () => [current, ...(await requestDirectory(directory, root.path))] : undefined
    const name = (entry: WorktreeLocation) =>
        entry.branch || `${t("chatInput.welcome.detached")} ${entry.commit?.slice(0, 8) ?? ""}`.trim()
    return (
        <LocationMenu
            choices={[current, ...linked]}
            description={tree.commit}
            icon={GitBranch}
            label={t("chatInput.location.worktree")}
            load={load}
            name={name}
            select={(path) =>
                directory ? requestDirectory(directory, root.path, path === current.path ? root.path : path) : setCwd(path)
            }
            testId="worktree-indicator"
            value={tree}
        />
    )
}

/** A writable opening displays only host-confirmed values. Without one the picker is a local inspector. */
export function WorkspaceIndicator({ roots, primary, worktreesEnabled, directory }: WorkspaceProps) {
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
            {tree && <WorktreeDetails current={tree} directory={directory} key={root.path} root={root} />}
        </div>
    )
}

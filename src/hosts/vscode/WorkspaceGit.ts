import type { WorkspaceLocation } from "@shared/multi-root/types"
import * as vscode from "vscode"
import { Logger } from "@/shared/services/Logger"

interface Repository {
    rootUri: vscode.Uri
    state: {
        HEAD?: { name?: string; commit?: string }
        onDidChange: vscode.Event<void>
    }
}

interface GitExtension {
    enabled: boolean
    onDidChangeEnablement: vscode.Event<boolean>
    getAPI(version: 1): {
        getRepository(uri: vscode.Uri): Repository | null
        onDidOpenRepository: vscode.Event<Repository>
        onDidCloseRepository: vscode.Event<Repository>
    }
}

/** Follow only repositories containing open folders; never discover or open sibling worktrees. */
export function watchWorkspaceGit(paths: readonly string[], changed: () => void) {
    const folders = (vscode.workspace.workspaceFolders ?? []).filter((folder) => paths.includes(folder.uri.fsPath))
    const snapshots = new Map<string, NonNullable<WorkspaceLocation["worktree"]>>()
    const subscriptions: vscode.Disposable[] = []
    let disposed = false
    let enablement: vscode.Disposable | undefined

    function clear() {
        for (const subscription of subscriptions.splice(0)) subscription.dispose()
    }

    function connect(git: GitExtension) {
        clear()
        if (!git.enabled) {
            if (snapshots.size === 0) return
            snapshots.clear()
            changed()
            return
        }
        const api = git.getAPI(1)
        const listeners = new Map<Repository, vscode.Disposable>()
        const refresh = () => {
            if (disposed) return
            const active = new Set<Repository>()
            let dirty = false
            for (const { uri } of folders) {
                const path = uri.fsPath
                const repo = api.getRepository(uri)
                if (repo) active.add(repo)
                const head = repo?.state.HEAD
                if (!repo || (!head?.name && !head?.commit)) {
                    if (snapshots.delete(path)) dirty = true
                    continue
                }
                const previous = snapshots.get(path)
                if (previous?.path === repo.rootUri.fsPath && previous.branch === head.name && previous.commit === head.commit) {
                    continue
                }
                snapshots.set(path, { path: repo.rootUri.fsPath, branch: head.name, commit: head.commit })
                dirty = true
            }
            for (const [repo, listener] of listeners) {
                if (active.has(repo)) continue
                listener.dispose()
                listeners.delete(repo)
            }
            for (const repo of active) {
                if (!listeners.has(repo)) listeners.set(repo, repo.state.onDidChange(refresh))
            }
            if (dirty) changed()
        }
        subscriptions.push(api.onDidOpenRepository(refresh), api.onDidCloseRepository(refresh), {
            dispose: () => {
                for (const listener of listeners.values()) listener.dispose()
            },
        })
        refresh()
    }

    const extension = vscode.extensions.getExtension<GitExtension>("vscode.git")
    if (extension && folders.length > 0) {
        void Promise.resolve(extension.activate())
            .then((git) => {
                if (disposed) return
                enablement = git.onDidChangeEnablement(() => connect(git))
                connect(git)
            })
            .catch(() => Logger.debug("[WorkspaceGit] Git integration unavailable"))
    }
    return {
        get: (path: string) => snapshots.get(path),
        dispose() {
            disposed = true
            enablement?.dispose()
            clear()
            snapshots.clear()
        },
    }
}

import fs from "fs/promises"
import * as path from "path"
import simpleGit, { GitPluginError, type SimpleGit } from "simple-git"
import { Logger } from "@/shared/services/Logger"

export const CHECKPOINT_NAME = "Dline Checkpoint"
export const CHECKPOINT_EMAIL = "checkpoint@dline.cc"

// Per child, starting at spawn and reset on output. Neither lock wait nor initialization uses this clock.
const IDLE_TIMEOUT_MS = 120_000
const completion = { onClose: true, onExit: false }

export function isGitTimeout(error: unknown): boolean {
    return error instanceof GitPluginError && error.plugin === "timeout"
}

/**
 * Timed commands must not own the shared index or branch locks. In particular, Windows can terminate
 * Git without letting it remove a lock. A detached HEAD and index keep those locks local to this attempt;
 * objects, ignore rules, worktree and history still belong to the same shadow repository.
 */
export async function runCheckpointCommit(
    shadow: string,
    workspace: string,
    indexMode: "cached" | "fresh",
    stage: (git: SimpleGit) => Promise<boolean>,
): Promise<string | undefined> {
    const options = {
        baseDir: path.dirname(shadow),
        completion,
        config: [`user.name=${CHECKPOINT_NAME}`, `user.email=${CHECKPOINT_EMAIL}`],
    }
    const git = simpleGit({ ...options, timeout: { block: IDLE_TIMEOUT_MS } })
    // Pass only process lookup, home/config discovery and temporary-directory settings.
    // In particular, do not forward editor commands or a parent Git process's repository overrides.
    const env = {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        TMPDIR: process.env.TMPDIR,
        GIT_DIR: shadow,
        GIT_COMMON_DIR: shadow,
        GIT_WORK_TREE: workspace,
    }
    const base = (await git.env(env).revparse(["--verify", "HEAD"])).trim()
    if (!base) throw new Error("Checkpoint shadow repository has no valid HEAD revision")

    const attempt = await fs.mkdtemp(path.join(shadow, "commit-"))
    const index = path.join(shadow, "index")
    const staged = path.join(attempt, "index")
    try {
        await fs.writeFile(path.join(attempt, "HEAD"), `${base}\n`)
        // read-tree preserves matching stat entries. Start without them when metadata cannot identify edits.
        if (indexMode === "cached") {
            try {
                await fs.copyFile(index, staged)
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
            }
        }
        git.env({ ...env, GIT_DIR: attempt, GIT_INDEX_FILE: staged })
        await git.raw(["read-tree", "--reset", "HEAD"])
        if (!(await stage(git))) return undefined
        const revision = (await git.revparse(["--verify", "HEAD"])).trim()
        if (!revision) throw new Error("Checkpoint commit has no valid HEAD revision")
        if (revision !== base) {
            await publishCommit(simpleGit(options).env(env), index, staged, revision, base)
        }
        return revision
    } finally {
        // simple-git resolves only after close, including when its timeout plugin requested termination.
        await fs.rm(attempt, { recursive: true, force: true }).catch((error) => {
            Logger.warn("Failed to remove private checkpoint staging directory:", error)
        })
    }
}

/**
 * Publish under the existing checkpoint mutex. Never interrupt a shared ref transaction or take over
 * someone else's index lock. The expected old value also protects against another host advancing HEAD.
 */
async function publishCommit(git: SimpleGit, index: string, staged: string, revision: string, base: string): Promise<void> {
    const lock = `${index}.lock`
    await fs.copyFile(staged, lock, fs.constants.COPYFILE_EXCL)
    try {
        await git.raw(["update-ref", "HEAD", revision, base])
        await fs.rename(lock, index)
    } catch (error) {
        await fs.rm(lock, { force: true })
        throw error
    }
}

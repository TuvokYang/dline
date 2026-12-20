import * as path from "path"
import type { EnvironmentItem } from "../environment/EnvironmentManager"

const SUMMARY_LIMIT = 128
const MAX_EDITED_FILES = 50

/** One active task described for environment details, independent of any runtime class. */
export interface ActiveTaskDescriptor {
    taskId: string
    summary: string
    phase: string
    files: ActiveTaskFiles
}

interface ActiveTaskFiles {
    readFileChanges(after: number): readonly { readonly path: string; readonly seq: number }[]
}

export interface ActiveTasksSnapshot {
    readonly text: string
    readonly entries: readonly EnvironmentItem[]
    acknowledge(): void
}

export interface ActiveTaskControllerSource {
    describeActiveTask?(): ActiveTaskDescriptor | undefined
}

export interface ActiveTasksSectionOptions {
    controllers: ActiveTaskControllerSource[]
    currentCwd: string
    /** Task ID to exclude from the active tasks list. */
    excludeTaskId?: string
}

/** Tracks which peer edits have entered one receiving task's conversation. */
export class ActiveTaskContext {
    // The tracker object also distinguishes a reopened peer from its previous incarnation.
    private readonly delivered = new WeakMap<ActiveTaskFiles, number>()

    capture(options: ActiveTasksSectionOptions): ActiveTasksSnapshot | undefined {
        const tasks = options.controllers
            .map((controller) => controller.describeActiveTask?.())
            .filter(isActiveTaskDescriptor)
            .filter((task) => task.taskId !== options.excludeTaskId)
        if (tasks.length === 0) return undefined

        const entries: EnvironmentItem[] = []
        const changes = new Map<ActiveTaskFiles, number>()
        for (const task of tasks) {
            const lines: string[] = []
            lines.push(`- id: ${task.taskId}`)
            lines.push(`  summary: ${truncateSummary(task.summary)}`)
            lines.push(`  phase: ${task.phase}`)
            const edits = task.files.readFileChanges(this.delivered.get(task.files) ?? 0)
            const shown = edits.slice(0, MAX_EDITED_FILES)
            const last = shown.at(-1)
            const state = lines.join("\n")
            if (last) {
                appendEditedFiles(
                    lines,
                    shown.map((edit) => edit.path),
                    edits.length - shown.length,
                    options.currentCwd,
                )
                changes.set(task.files, last.seq)
            }
            entries.push({ id: task.taskId, text: lines.join("\n"), state, event: !!last })
        }

        return {
            entries,
            text: ["# Active Tasks", ...entries.map((entry) => entry.text)].join("\n"),
            acknowledge: () => {
                for (const [files, seq] of changes) {
                    this.delivered.set(files, Math.max(seq, this.delivered.get(files) ?? 0))
                }
            },
        }
    }
}

/**
 * Check whether a controller produced a renderable active task description.
 * @param value Descriptor returned by a controller, if any.
 * @returns True when the value can be formatted as an active task.
 */
function isActiveTaskDescriptor(value: ActiveTaskDescriptor | undefined): value is ActiveTaskDescriptor {
    return value !== undefined && typeof value.taskId === "string"
}

/**
 * Truncate a task summary to the configured character limit.
 * @param summary Raw task summary.
 * @returns Summary capped at 128 characters with ellipsis when truncated.
 */
function truncateSummary(summary: string): string {
    if (summary.length <= SUMMARY_LIMIT) {
        return summary
    }

    return `${summary.slice(0, SUMMARY_LIMIT - 1)}…`
}

/**
 * Append edited-file lines for one task.
 * @param lines Mutable output lines.
 * @param files Absolute or relative edited file paths.
 * @param remaining Number of edits left for later rounds.
 * @param currentCwd Current cwd used to produce readable relative paths.
 */
function appendEditedFiles(lines: string[], files: string[], remaining: number, currentCwd: string): void {
    lines.push("  editedFiles:")
    for (const file of files) {
        lines.push(`    - ${formatFilePath(file, currentCwd)}`)
    }
    if (remaining > 0) lines.push(`    - ... ${remaining} more`)
}

/**
 * Format a file path relative to the current cwd when possible.
 * @param file File path to format.
 * @param currentCwd Current working directory.
 * @returns POSIX-style readable path.
 */
function formatFilePath(file: string, currentCwd: string): string {
    const relativePath = path.isAbsolute(file) ? path.relative(currentCwd, file) : file
    return relativePath.replace(/\\/g, "/")
}

import type { CommandLocation } from "@shared/multi-root/types"

/** A preference of one live opening, never a change to the task's workspace roots. */
export class TaskCommandDirectory {
    private selected?: CommandLocation
    private context?: Readonly<CommandLocation>
    private generation = 0

    constructor(readonly initial: string) {}

    get location(): Readonly<CommandLocation> {
        return this.selected ?? { rootPath: this.initial }
    }

    get contextLocation(): Readonly<CommandLocation> {
        return this.context ?? { rootPath: this.initial }
    }

    refreshContext() {
        this.context = this.location
    }

    get override(): string | undefined {
        return this.selected?.worktree?.path ?? this.selected?.rootPath
    }

    get path(): string {
        return this.override ?? this.initial
    }

    /** A slow Git lookup must not replace a newer choice, even if that choice was rejected. */
    beginSelection() {
        const generation = ++this.generation
        return (location: CommandLocation) => {
            if (generation !== this.generation) return false
            this.selected = location
            return true
        }
    }

    disableWorktrees() {
        if (this.selected?.worktree) this.selected = { rootPath: this.selected.rootPath }
    }
}

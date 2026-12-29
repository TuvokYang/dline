import { getPrompt } from "@core/prompts/i18n"
import type { PromptSettingsSnapshot } from "@core/prompts/system-prompt-cache/SystemPromptCacheService"
import type { CommandLocation } from "@shared/multi-root/types"

/** One representation for the context prefix and subsequent directory changes. */
export function describeDirectory(location: Readonly<CommandLocation>): string {
    const cwd = location.worktree?.path ?? location.rootPath
    const root = location.worktree ? ` (${location.rootPath})` : ""
    const value = `${cwd}${root}`.replace(/[\r\n\t]+/g, " ")
    return `# ${getPrompt("runtimeEnvironment", "taskDirectory")}\n${value}`
}

export interface EnvironmentItem {
    readonly id: string
    readonly text: string
    /** Stable state, excluding event text such as newly delivered file edits. */
    readonly state?: string
    readonly event?: boolean
}

/** Snapshot sections can be replayed or removed. Setting edits are events scoped to one frozen prompt. */
class EnvironmentBaseline {
    readonly sections = new Map<string, Map<string, string>>()
    settings?: PromptSettingsSnapshot
}

/** Wrap environment sections in the model-visible block and its update-kind notice. */
export function formatEnvironmentDetails(body: string, full: boolean): string {
    const notice = getPrompt("runtimeEnvironment", full ? "fullSnapshot" : "incrementalChanges")
    return body
        ? `<environment_details>\n${notice}\n\n${body}\n</environment_details>`
        : `<environment_details>\n${notice}\n</environment_details>`
}

/** A baseline belongs to one conversation context, never to a workspace or a provider. */
export class EnvironmentManager {
    private baseline = new EnvironmentBaseline()
    private count = 0
    private lastRequest?: string

    reset() {
        this.baseline = new EnvironmentBaseline()
        this.count = 0
        this.lastRequest = undefined
    }

    begin(interval: number, requestId?: string, preview = false) {
        const previous = this.baseline
        const initial = this.count === 0
        const full = initial || (interval > 0 && this.count >= interval)
        return new EnvironmentFrame(previous, initial, full, (next) => {
            // Concurrent previews, late receipts and repeat acknowledgements cannot advance the clock.
            if (preview || previous !== this.baseline || (requestId !== undefined && requestId === this.lastRequest)) return false
            this.baseline = next
            this.lastRequest = requestId
            this.count = full ? 1 : this.count + 1
            return true
        })
    }
}

/** Collect structured entries before formatting. User content may itself contain headings and newlines. */
export class EnvironmentFrame {
    private readonly next = new EnvironmentBaseline()
    private readonly output: string[] = []

    constructor(
        private readonly previous: EnvironmentBaseline,
        readonly initial: boolean,
        readonly full: boolean,
        private readonly commit: (next: EnvironmentBaseline) => boolean,
    ) {}

    event(text: string) {
        if (text.trim()) this.output.push(text.trim())
    }

    /** A new prompt includes the baseline itself. Later edits, including reversals, are one-shot events. */
    settings(snapshot: PromptSettingsSnapshot | undefined) {
        if (!snapshot) return
        const previous = this.previous.settings
        const last = previous?.baseline === snapshot.baseline ? previous.current : snapshot.baseline
        this.next.settings = snapshot
        for (const [key, text] of Object.entries(snapshot.current)) {
            if (last[key] !== text) this.event(text)
        }
    }

    field(title: string, text: string, initialValue?: string) {
        const value = text.trim()
        const old = this.previous.sections.get(title)?.get(title)
        if (value) this.next.sections.set(title, new Map([[title, value]]))
        if (this.initial && initialValue === value) return
        if (this.full || value !== old) this.event(value)
    }

    retain(title: string) {
        const previous = this.previous.sections.get(title)
        if (previous) this.next.sections.set(title, previous)
    }

    items(title: string, entries: readonly EnvironmentItem[], empty?: string) {
        const old = this.previous.sections.get(title)
        const values = new Map<string, string>()
        this.next.sections.set(title, values)
        const changes: string[] = []
        for (const entry of entries) {
            const state = entry.state ?? entry.text
            values.set(entry.id, state)
            if (this.full || entry.event || old?.get(entry.id) !== state) changes.push(entry.text)
        }
        if (!this.full && old) {
            for (const id of old.keys()) {
                if (!values.has(id)) changes.push(`- ${getPrompt("runtimeEnvironment", "removed")}: ${id}`)
            }
        }
        if (this.full && !entries.length && empty) changes.push(empty)
        if (changes.length) this.event(`# ${title}\n${changes.join("\n")}`)
    }

    finish(acknowledge: () => void) {
        // Pressure is measured after the rest of the environment has been rendered.
        const pressure = new Map<string, string>()
        this.next.sections.set("pressure", pressure)
        if (!this.full) {
            for (const [title, entries] of this.previous.sections) {
                if (entries.size && !this.next.sections.has(title)) {
                    this.event(`# ${title}\n${getPrompt("runtimeEnvironment", "removed")}`)
                }
            }
        }
        const text = this.output.length ? formatEnvironmentDetails(this.output.join("\n\n"), this.full) : ""
        return {
            text,
            includeWarning: (warning: string) => {
                pressure.set("warning", warning)
                return this.full || this.previous.sections.get("pressure")?.get("warning") !== warning
            },
            acknowledge: () => {
                if (this.commit(this.next)) acknowledge()
            },
        }
    }
}

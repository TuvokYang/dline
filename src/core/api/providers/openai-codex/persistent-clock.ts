import { renderPrompt } from "@core/prompts/i18n"
import type { ThinkingConfig } from "@shared/proto/dline/models/metadata"

/** Keeps a model-declared deadline stable during active work, not per tool request. */
export class CodexPersistentClock {
    private active?: { readonly startedAt: number; renewedAt: number }

    guidance(preset: ThinkingConfig, startedAt: number | undefined, now: number): string {
        const mode = renderPrompt("responses", "codexPersistentMode")
        const budget = preset.persistentBudgetSeconds
        if (startedAt === undefined || !budget) return mode

        if (this.active?.startedAt !== startedAt) this.active = { startedAt, renewedAt: startedAt }
        const interval = preset.persistentRefreshSeconds
        if (interval && now - this.active.renewedAt >= interval * 1000) this.active.renewedAt = now
        const anchor = interval ? this.active.renewedAt : startedAt
        const deadline = `${new Date(anchor + budget * 1000).toISOString().slice(0, 19).replace("T", " ")} UTC`
        return `${mode}\n\n${renderPrompt("responses", "codexPersistentDeadline", { DEADLINE: deadline })}`
    }
}

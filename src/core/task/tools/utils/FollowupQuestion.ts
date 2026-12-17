import type { ToolUse } from "@core/assistant-message"
import { parsePartialArrayString } from "@shared/array"

function isText(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0
}

/** Native arrays arrive as JSON text in ToolUse; XML supplies the same JSON directly. */
export function parseFollowup({ question, options }: ToolUse["params"]) {
    if (!isText(question) || !options) return undefined
    let answers: unknown
    try {
        answers = typeof options === "string" ? JSON.parse(options) : options
    } catch {
        return undefined
    }
    if (!Array.isArray(answers) || answers.length < 2 || answers.length > 5 || !answers.every(isText)) return undefined
    return { question, options: answers }
}

/** A previously presented interaction may predate required options and strict JSON. */
export function restoredOptions(raw: string | undefined): string[] {
    const answers: unknown = typeof raw === "string" ? parsePartialArrayString(raw) : raw
    return Array.isArray(answers) && answers.every((answer) => typeof answer === "string") ? answers : []
}

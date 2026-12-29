import type { TerminalCompletionDetails } from "./types"

/** Evidence of execution and capture quality are independent. Only owned exit events can prove success. */
export function commandOutcome(details?: TerminalCompletionDetails) {
    if (details?.disposition === "not_started" || details?.disposition === "interrupted") return details.disposition
    if (details?.signal) return "failed"
    if (typeof details?.exitCode !== "number") return "unverified"
    return details.exitCode === 0 ? "completed" : "failed"
}

export function isCommandCompletionSuccessful(details: TerminalCompletionDetails | undefined): boolean {
    return commandOutcome(details) === "completed"
}

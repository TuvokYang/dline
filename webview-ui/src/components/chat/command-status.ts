/** Only a recorded exit code on a completed command supplies a success/failure verdict. */
export function commandOutcome<Status extends string>(status: Status, exitCode?: number): Status | "success" | "failed" {
    if (status !== "completed" || exitCode == null) return status
    return exitCode === 0 ? "success" : "failed"
}

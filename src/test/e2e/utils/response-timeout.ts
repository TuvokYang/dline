import { test } from "@playwright/test"

export const FUNCTIONAL_RESPONSE_MS = 10_000
export const VSCODE_LAUNCH_MS = 30_000

/** Bound business waits only when the running project defines a response budget. */
export function responseTimeout(fallback: number): number {
    const limit = test.info().project.metadata.responseTimeoutMs
    return typeof limit === "number" ? Math.min(fallback, limit) : fallback
}

/**
 * Display labels for ChatGPT / OpenAI Codex subscription plans.
 *
 * Raw wire values come from JWT `chatgpt_plan_type` claims and `/wham/usage`
 * `plan_type` (`plus`, `prolite`, `pro`, `promax`, etc., matching upstream
 * `codex-rs/protocol/src/auth.rs`).
 */
const PLAN_LABELS: Readonly<Record<string, string>> = {
    free: "Free",
    go: "Go",
    plus: "Plus",
    prolite: "Pro 100",
    pro: "Pro 200",
    promax: "Pro 500",
    team: "Team",
    self_serve_business_prolite: "Business Pro 100",
    business: "Business",
    enterprise: "Enterprise",
    hc: "Enterprise",
    edu: "Edu",
    education: "Edu",
    edu_plus: "Edu Plus",
    edu_pro: "Edu Pro",
}

/**
 * Format a ChatGPT / OpenAI Codex plan identifier for UI display.
 *
 * Returns `undefined` for empty values or `"unknown"` so callers omit an
 * unhelpful badge rather than rendering placeholder text.
 */
export function formatCodexPlan(value: string | undefined): string | undefined {
    const trimmed = value?.trim()
    if (!trimmed) return undefined
    const normalized = trimmed.toLowerCase()
    if (normalized === "unknown") return undefined
    const known = PLAN_LABELS[normalized]
    if (known) return known
    return trimmed
        .split(/[\s_-]+/)
        .filter((segment) => segment.length > 0)
        .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
        .join(" ")
}

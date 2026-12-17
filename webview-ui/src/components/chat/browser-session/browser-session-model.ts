import { type BrowserAction, browserActions, type UiMessage } from "@shared/ExtensionMessage"
import { englishUiTranslator, type UiTranslator } from "@/i18n/messages"
import type { BrowserSessionEnd } from "../chat-view/utils/chatRowKinds"
import { isRoundStartCheckpoint } from "../chat-view/utils/checkpointRows"

export interface BrowserSessionState {
    url?: string
    screenshot?: string
    mousePosition?: string
    consoleLogs?: string
}

export interface BrowserSessionAction {
    messageTs: number
    action: BrowserAction
    coordinate?: string
    text?: string
}

export interface BrowserSessionPage {
    resultTs: number
    state: BrowserSessionState
}

/** The order here is the transcript order, not the display timestamp order. */
export interface BrowserSessionStep {
    key: number
    lead: UiMessage[]
    action?: BrowserSessionAction
    page?: BrowserSessionPage
    pageIndex?: number
}

export interface BrowserSessionProjection {
    pages: BrowserSessionPage[]
    steps: BrowserSessionStep[]
    initialUrl: string
    hasPendingApproval: boolean
}

/** What the session card says it is doing. */
export type BrowserSessionPhase = "awaiting_approval" | "declined" | "running" | "completed" | "interrupted" | "failed"

function parseRecord(text: string | undefined): Record<string, unknown> | undefined {
    if (!text) return undefined
    try {
        const value: unknown = JSON.parse(text)
        return typeof value === "object" && value !== null && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : undefined
    } catch {
        return undefined
    }
}

function optionalString(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined
}

function parseResult(message: UiMessage): BrowserSessionState {
    const result = parseRecord(message.text)
    return {
        url: optionalString(result?.currentUrl),
        screenshot: optionalString(result?.screenshot),
        mousePosition: optionalString(result?.currentMousePosition),
        consoleLogs: optionalString(result?.logs),
    }
}

function parseAction(message: UiMessage): BrowserSessionAction | undefined {
    const value = parseRecord(message.text)
    const action = optionalString(value?.action)
    if (!action || !browserActions.includes(action as BrowserAction)) return undefined
    return {
        messageTs: message.ts,
        action: action as BrowserAction,
        coordinate: optionalString(value?.coordinate),
        text: optionalString(value?.text),
    }
}

function isLaunch(message: UiMessage): boolean {
    return message.ask === "browser_action_launch" || message.say === "browser_action_launch"
}

function isBrowserRow(message: UiMessage): boolean {
    return isLaunch(message) || message.say === "browser_action" || message.say === "browser_action_result"
}

/**
 * The member whose expansion state stands for the whole session. A browser row
 * keeps no expansion of its own, so using one never collides with a thinking
 * row inside the session.
 */
export function browserSessionAnchor(messages: readonly UiMessage[]): UiMessage | undefined {
    return messages.find(isBrowserRow) ?? messages[0]
}

export function hasCancelledBrowserApiRequest(messages: UiMessage[]): boolean {
    const lastApiRequest = [...messages].reverse().find((message) => message.say === "api_req_started")
    const value = parseRecord(lastApiRequest?.text)
    return value?.cancelReason !== undefined && value?.cancelReason !== null
}

/** The one-line description of a browser action, as the session card and its steps list it. */
export function describeBrowserAction(
    action: Pick<BrowserSessionAction, "action" | "coordinate" | "text">,
    t: UiTranslator = englishUiTranslator,
): string {
    switch (action.action) {
        case "launch":
            return t("chatRows.browser.action.launch", { url: action.text ?? "" })
        case "click":
            return t("chatRows.browser.action.click", { coordinate: action.coordinate?.replace(",", ", ") ?? "" })
        case "type":
            return t("chatRows.browser.action.type", { text: action.text ?? "" })
        case "scroll_down":
            return t("chatRows.browser.action.scrollDown")
        case "scroll_up":
            return t("chatRows.browser.action.scrollUp")
        case "close":
            return t("chatRows.browser.action.close")
        default:
            // An action the product does not name is reported by its protocol name.
            return action.action
    }
}

/**
 * Describe a browser row drawn without its session card.
 *
 * The result payload carries a full screenshot data URL, so only the fields a
 * reader needs are taken from it; the payload itself is never shown.
 */
export function describeBrowserMessage(message: UiMessage, t: UiTranslator = englishUiTranslator): string {
    if (isLaunch(message)) return describeBrowserAction({ action: "launch", text: launchUrl(message) }, t)
    if (message.say === "browser_action") {
        const action = parseAction(message)
        return action ? describeBrowserAction(action, t) : t("chatRows.browser.message.action")
    }
    if (message.say === "browser_action_result") {
        if (!message.text) return t("chatRows.browser.message.opening")
        const url = parseResult(message).url
        return url ? t("chatRows.browser.message.page", { url }) : t("chatRows.browser.message.pageCaptured")
    }
    return t("chatRows.browser.message.activity")
}

function launchUrl(message: UiMessage): string {
    return optionalString(parseRecord(message.text)?.url) ?? message.text ?? ""
}

/** Rebuild only from the retained rows. A result belongs to the immediately preceding action in this round. */
export function projectBrowserSession(messages: readonly UiMessage[]): BrowserSessionProjection {
    const pages: BrowserSessionPage[] = []
    const steps: BrowserSessionStep[] = []
    let initialUrl = ""
    let hasPendingApproval = false
    let step: BrowserSessionStep | undefined
    for (const message of messages) {
        const result = message.say === "browser_action_result"
        if (result) {
            // Launch emits an empty loading signal before the first actual capture.
            hasPendingApproval = false
            if (!message.text) continue
        }
        if (!step || step.page || (step.action && !result) || isRoundStartCheckpoint(message)) {
            step = { key: message.ts, lead: [] }
            steps.push(step)
        }
        if (isLaunch(message)) {
            initialUrl = launchUrl(message)
            hasPendingApproval = message.ask === "browser_action_launch"
            step.action = { messageTs: message.ts, action: "launch", text: initialUrl }
        } else if (message.say === "browser_action") {
            step.action = parseAction(message)
        } else if (result) {
            const page = { resultTs: message.ts, state: parseResult(message) }
            step.page = page
            step.pageIndex = pages.length
            pages.push(page)
        } else {
            step.lead.push(message)
        }
    }
    return { pages, steps, initialUrl, hasPendingApproval }
}

/** A later round's restore point must not appear before the launch. */
export function headCheckpoint(steps: readonly BrowserSessionStep[]): UiMessage | undefined {
    const first = steps[0]?.lead[0]
    return first && isRoundStartCheckpoint(first) ? first : undefined
}

/**
 * How the summary counts browser calls, in the order it lists them. Closing
 * the browser is how a session ends, which the header already reports.
 */
const ACTION_TALLIES: readonly { readonly actions: readonly BrowserAction[] }[] = [
    { actions: ["launch"] },
    { actions: ["click"] },
    { actions: ["type"] },
    { actions: ["scroll_down", "scroll_up"] },
]

/** "1 launch, 3 clicks, 2 scrolls · 2 thoughts · 6 rounds", counted the way an exploration run counts its calls. */
export function summarizeBrowserSession(steps: readonly BrowserSessionStep[], t: UiTranslator = englishUiTranslator): string {
    const actions = steps.flatMap((step) => (step.action ? [step.action] : []))
    const calls = ACTION_TALLIES.flatMap(({ actions: kinds }) => {
        const count = actions.filter((entry) => kinds.includes(entry.action)).length
        if (count === 0) return []
        switch (kinds[0]) {
            case "launch":
                return [t("chatRows.browser.summary.launch", { count })]
            case "click":
                return [t("chatRows.browser.summary.click", { count })]
            case "type":
                return [t("chatRows.browser.summary.input", { count })]
            default:
                return [t("chatRows.browser.summary.scroll", { count })]
        }
    })
    const thoughts = steps.flatMap((step) => step.lead).filter((message) => message.say === "reasoning").length
    const rounds = actions.length
    const parts: string[] = []
    if (calls.length > 0) parts.push(calls.join(", "))
    if (thoughts > 0) parts.push(t("chatRows.browser.summary.thought", { count: thoughts }))
    if (rounds > 1) parts.push(t("chatRows.browser.summary.rounds", { count: rounds }))
    return parts.join(" · ")
}

interface BrowserSessionPhaseInput {
    end: BrowserSessionEnd
    isLast: boolean
    projection: Pick<BrowserSessionProjection, "hasPendingApproval">
    messages: UiMessage[]
    lastModifiedMessage?: UiMessage
}

/**
 * Resolve what the session card reports.
 *
 * How the session stopped is known when it was grouped; only a session the
 * transcript still ends in depends on the task's latest row.
 */
export function resolveBrowserSessionPhase(input: BrowserSessionPhaseInput): BrowserSessionPhase {
    switch (input.end) {
        case "closed":
        case "ended":
            // A launch that never produced a page was not approved.
            return input.projection.hasPendingApproval ? "declined" : "completed"
        case "failed":
            return "failed"
        case "interrupted":
            return "interrupted"
    }
    if (!input.isLast) return input.projection.hasPendingApproval ? "declined" : "completed"
    const latestAsk = input.lastModifiedMessage?.ask
    if (latestAsk === "resume_task" || latestAsk === "resume_completed_task" || latestAsk === "api_req_failed") {
        return "interrupted"
    }
    if (hasCancelledBrowserApiRequest(input.messages)) return "interrupted"
    return input.projection.hasPendingApproval ? "awaiting_approval" : "running"
}

/** Message keys for each phase, resolved where the card header renders. */
const PHASE_LABEL_KEYS = {
    awaiting_approval: "chatRows.browser.phase.awaitingApproval",
    declined: "chatRows.browser.phase.declined",
    running: "chatRows.browser.phase.running",
    completed: "chatRows.browser.phase.completed",
    interrupted: "chatRows.browser.phase.interrupted",
    failed: "chatRows.browser.phase.failed",
} as const

/** The header sentence for a phase, in the rendering surface's language. */
export function browserSessionPhaseLabel(phase: BrowserSessionPhase, t: UiTranslator = englishUiTranslator): string {
    return t(PHASE_LABEL_KEYS[phase])
}

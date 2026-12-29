import { isCompletedFocusChainItem, parseFocusChainItem } from "@shared/focus-chain-utils"
import {
    extractExampleItems,
    extractFocusChainItemsFromText,
    getUncheckedFocusChainItemAtIndex,
    hasNewChecklistHeader,
    isAllItemsCompleted,
    mergeCompletedItems,
    mergeInProgressItem,
} from "./file-utils"
import { FocusChainPrompts } from "./prompts"

export interface ChecklistUpdateState {
    readonly checklist: string | null
    readonly currentItem: number | null
    readonly warnedSkip: boolean
}

export type ChecklistUpdateDecision =
    | {
          readonly kind: "accepted"
          readonly checklist: string
          readonly currentItem: number | null
          readonly archive?: string
          readonly warnSkip?: true
      }
    /**
     * `message` is the correction the model receives; `diagnostic` is the one-line reason shown to
     * the user. Requiring both keeps model instructions out of the user-visible error row.
     */
    | { readonly kind: "rejected"; readonly message: string; readonly diagnostic: string; readonly blockTools?: true }

/** Only new phases require grouped items. Existing lists, including older flat lists, stay editable. */
function startChecklist(previous: string | null, report: string): ChecklistUpdateDecision {
    if (previous && !hasNewChecklistHeader(report)) {
        return {
            kind: "rejected",
            message: FocusChainPrompts.allCompletedAlready,
            diagnostic: "Focus Chain: every item is already complete. Update rejected.",
        }
    }
    const [title, ...body] = report
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
    if (!title?.startsWith("# ")) {
        return {
            kind: "rejected",
            message: FocusChainPrompts.titleRequired,
            diagnostic: "Focus Chain: a new checklist must start with a # Title. Update rejected.",
        }
    }

    const invalidSection = {
        kind: "rejected",
        message: FocusChainPrompts.sectionRequired,
        diagnostic: "Focus Chain: a new checklist requires ## sections with non-empty items. Update rejected.",
    } as const
    let section: "missing" | "empty" | "populated" = "missing"
    let hasUnchecked = false
    for (const line of body) {
        if (line.startsWith("## ")) {
            if (section === "empty") return invalidSection
            section = "empty"
            continue
        }
        const item = parseFocusChainItem(line)
        if (section === "missing" || !item?.text) return invalidSection
        section = "populated"
        hasUnchecked ||= !item.checked
    }
    if (section !== "populated") return invalidSection
    if (!hasUnchecked) {
        return {
            kind: "rejected",
            message: FocusChainPrompts.uncheckedItemRequired,
            diagnostic: "Focus Chain: a new checklist requires at least one unchecked item. Update rejected.",
        }
    }
    return { kind: "accepted", checklist: report, currentItem: null, ...(previous ? { archive: previous } : {}) }
}

/** Evaluate against the last committed list; no state, file, or presentation is changed here. */
export function evaluateChecklistUpdate(state: ChecklistUpdateState, report: string): ChecklistUpdateDecision {
    const previous = state.checklist
    if (previous === report) return { kind: "accepted", checklist: report, currentItem: state.currentItem }
    if (!previous || isAllItemsCompleted(previous)) return startChecklist(previous, report)
    if (hasNewChecklistHeader(report)) {
        return {
            kind: "rejected",
            message: FocusChainPrompts.tamperingRejected,
            diagnostic: "Focus Chain: the checklist still has unfinished items. Update rejected.",
        }
    }

    const examples = () => extractExampleItems(previous, 3).join("\n")
    const reportedItems = extractFocusChainItemsFromText(report)
    const hasCompleted = reportedItems.some(isCompletedFocusChainItem)
    const hasCurrent = reportedItems.some((item) => !isCompletedFocusChainItem(item))
    if (!hasCompleted && hasCurrent) {
        const result = mergeInProgressItem(previous, report)
        if (!result.updatedText) {
            return {
                kind: "rejected",
                message: FocusChainPrompts.inProgressMismatchRejected(examples()),
                diagnostic: "Focus Chain: the current item does not match the checklist. Update rejected.",
            }
        }
        return { kind: "accepted", checklist: result.updatedText, currentItem: result.matchedItemIndex }
    }

    const merged = mergeCompletedItems(previous, report)
    if (merged.unmatchedItems.length > 0) {
        return {
            kind: "rejected",
            message: FocusChainPrompts.itemMismatchRejected(
                merged.unmatchedItems.map((item) => `- ${item}`).join("\n"),
                examples(),
            ),
            diagnostic: "Focus Chain: some items do not match the checklist. Update rejected.",
            blockTools: true,
        }
    }
    let checklist = merged.mergedText
    let currentItem = getUncheckedFocusChainItemAtIndex(checklist, state.currentItem) !== null ? state.currentItem : null
    if (hasCompleted && hasCurrent) {
        const current = mergeInProgressItem(checklist, report)
        if (current.updatedText) {
            checklist = current.updatedText
            currentItem = current.matchedItemIndex
        }
    }
    const skipped = skipsNewlyCompletedItem(previous, checklist)
    if (skipped && state.warnedSkip) {
        return {
            kind: "rejected",
            message: FocusChainPrompts.skipOrderRejected(examples()),
            diagnostic: "Focus Chain: items must be completed in order. Update rejected.",
        }
    }
    return { kind: "accepted", checklist, currentItem, ...(skipped ? { warnSkip: true as const } : {}) }
}

/** Historical out-of-order completions must not prevent a legitimate backfill. */
function skipsNewlyCompletedItem(previous: string, next: string): boolean {
    const text = (item: string) => item.replace(/^-\s*\[[ xX]\]\s*/, "").trim()
    const oldCompleted = new Set(extractFocusChainItemsFromText(previous).filter(isCompletedFocusChainItem).map(text))
    let seenUnchecked = false
    for (const item of extractFocusChainItemsFromText(next)) {
        if (!isCompletedFocusChainItem(item)) seenUnchecked = true
        else if (seenUnchecked && !oldCompleted.has(text(item))) return true
    }
    return false
}

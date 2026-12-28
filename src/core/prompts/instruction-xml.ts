import { tagAttributes } from "@core/task/utils/tag-attributes"
import { SLASH_TYPE_DESC } from "@shared/slashContext"
import { EMPTY_FEEDBACK, FEEDBACK_HEADING, FEEDBACK_SLOT } from "./i18n/en/system/toolUseGuidelines"

/** Only the host supplies capability metadata. This is not a tool invocation. */
export function capabilityInstructions(kind: "skill" | "workflow", name: string, body: string): string {
    const attributes = tagAttributes({ name, desc: SLASH_TYPE_DESC[kind] })
    return `<${kind} ${attributes}>\n${instructionText(body)}\n</${kind}>\n`
}

/** Escape user-controlled character data once, never an operation template. */
export function instructionText(value: string): string {
    return value.replaceAll("&", "\x26amp;").replaceAll("<", "\x26lt;").replaceAll(">", "\x26gt;")
}

/** Keep every line of user input in the same Markdown quote, including apparent headings. */
export function feedbackText(value: string): string {
    return instructionText(value).replace(/\r\n?|\n/g, "\n> ")
}

export function quotedFeedback(value: string): string {
    const trimmed = value.trim()
    return trimmed ? `> ${feedbackText(trimmed)}` : EMPTY_FEEDBACK
}

/** Split the trusted template before adding user text or resource parts. */
export function feedbackFrame(instruction: string) {
    const slot = instruction.indexOf(FEEDBACK_SLOT)
    if (slot < 0) throw new Error("Missing explicit instruction feedback section")
    return {
        opening: `${instruction.slice(0, slot)}${FEEDBACK_HEADING}\n\n`,
        closing: instruction.slice(slot + FEEDBACK_SLOT.length),
    }
}

export function withInstructionFeedback(instruction: string, feedback: string): string {
    if (!feedback.trim()) return instruction
    const frame = feedbackFrame(instruction)
    return frame.opening + quotedFeedback(feedback) + frame.closing
}

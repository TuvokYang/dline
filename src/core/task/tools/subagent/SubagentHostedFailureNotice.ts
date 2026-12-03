import type { ClineStorageMessage, ClineTextContentBlock } from "@shared/messages"
import { ServerTool } from "@/shared/proto/dline/models/metadata"

/**
 * Reporting provider-hosted failures back to the model.
 *
 * A provider-hosted call is executed by the provider and cannot be replayed, so
 * when one fails the runner cannot silently retry it. The model needs the tool,
 * the attempted query and the provider error to decide how to continue. Folding
 * that notice into the trailing user message keeps the transcript legal.
 */

/** One provider-hosted call that reached a failed terminal state this round. */
export interface HostedServerToolFailure {
    readonly tool: ServerTool
    readonly query: string
    readonly error: string
}

function hostedServerToolLabel(tool: ServerTool): string {
    return tool === ServerTool.CODE_EXECUTION ? "code execution" : "web search"
}

/**
 * Describe failed hosted calls so the model can choose what to do next.
 *
 * A provider-hosted call is not replayable, so the runner cannot silently retry
 * it. Naming the tool, the attempted query, and the provider error gives the
 * model what it needs to retry differently, switch tools, or proceed without it.
 */
export function buildHostedServerToolFailureNotice(failures: readonly HostedServerToolFailure[]): string {
    const lines = failures.map((failure) => {
        const label = hostedServerToolLabel(failure.tool)
        const query = failure.query.trim()
        const subject = query ? `${label} for "${query}"` : label
        return `- Provider-hosted ${subject} failed: ${failure.error}`
    })
    return [
        "The provider-hosted tool call(s) below ended without a result, and the response that contained them was lost:",
        ...lines,
        "",
        "These results cannot be recovered automatically. Decide how to continue: retry with a different query, use another available tool, or proceed with what you already know. Do not repeat an identical failing call more than once.",
    ].join("\n")
}

/**
 * Fold the failure notice into the trailing user message.
 *
 * Returns false when the transcript does not end in a user message. The caller
 * must treat that as a failed recovery rather than continuing, because a run
 * that resumed without the notice would retry blind. Appending a separate
 * message is not an option: it would break the user/assistant alternation
 * providers require.
 */
export function appendHostedServerToolFailureNotice(
    conversation: ClineStorageMessage[],
    failures: readonly HostedServerToolFailure[],
): boolean {
    if (failures.length === 0) return false

    const lastIndex = conversation.length - 1
    const lastMessage = conversation[lastIndex]
    if (!lastMessage || lastMessage.role !== "user" || !Array.isArray(lastMessage.content)) return false

    const notice = { type: "text", text: buildHostedServerToolFailureNotice(failures) } as ClineTextContentBlock
    conversation[lastIndex] = { ...lastMessage, content: [...lastMessage.content, notice] }
    return true
}

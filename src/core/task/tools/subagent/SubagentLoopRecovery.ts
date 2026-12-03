import type { GenerationLoopChannel } from "@core/api/stream/generation-loop-detector"
import { formatResponse } from "@core/prompts/responses"
import type { ClineAssistantContent, ClineStorageMessage, ClineTextContentBlock } from "@shared/messages"
import { splitResumedHostedResults } from "@shared/messages/hosted-tool-deferral"

/**
 * Recovering from a reply that stopped adding information.
 *
 * A generation loop is not a cancelled run and not a failed turn: the attempt
 * that repeated itself is worth nothing, so it is dropped, and the run asks
 * again from the facts it already has. Everything the Provider already did
 * survives that drop — the hosted work it executed and the usage it billed —
 * because neither can be replayed.
 */

/**
 * Pause between consecutive loop stops.
 *
 * The first stop resumes at once: the repetition was already paid for, so an
 * extra wait only makes the run slower. A second stop shortly after suggests the
 * model is stuck on the same reply, and a bounded pause lets the request settle
 * before it is charged to the turn budget again. There is no stop count that
 * ends the run: convergence stays with the existing turn-failure, output-budget
 * and cancellation owners.
 */
const LOOP_STOP_BACKOFF_MS = [0, 250, 1_000] as const

/** How long to wait before the next request after `stopCount` consecutive loop stops. */
export function loopStopBackoffMs(stopCount: number): number {
    const index = Math.max(0, stopCount - 1)
    return LOOP_STOP_BACKOFF_MS[Math.min(index, LOOP_STOP_BACKOFF_MS.length - 1)] ?? 0
}

/**
 * Say which reply was stopped, without claiming the run ended.
 *
 * The runner reports this as progress, not as a result: the run is still going,
 * and a terminal status would make the caller treat the stop as the outcome.
 */
export function describeLoopStop(channel: GenerationLoopChannel): string {
    const repeated = channel === "reasoning" ? "reasoning" : "reply"
    return `Stopped a repeating ${repeated} that added no new information. The run continues from its current facts.`
}

/**
 * Hand the next request one short correction after a loop stop.
 *
 * The dropped attempt never became an assistant turn, so the transcript still
 * ends in a user message and the correction joins it; nothing about the repeated
 * content is written back. Hosted work the Provider already executed is the one
 * exception: it is kept verbatim, because it cannot be asked for again.
 *
 * @param conversation Canonical subagent transcript, updated in place.
 * @param hostedBlocks Replay blocks received during the dropped attempt.
 * @param channel Which output repeated.
 */
export function appendLoopStopRecovery(
    conversation: ClineStorageMessage[],
    hostedBlocks: readonly ClineAssistantContent[],
    channel: GenerationLoopChannel,
): void {
    if (hostedBlocks.length > 0) {
        const hostedTurn = splitResumedHostedResults(hostedBlocks)
        conversation.push({ role: "assistant", content: [...hostedTurn.resumed, ...hostedTurn.others] })
    }
    appendUserFeedback(conversation, formatResponse.generationLoopWarning({ channel }))
}

/**
 * Hand runtime feedback to the model without inventing an assistant turn.
 *
 * When the response produced nothing worth storing, the transcript still ends
 * in a user message, and the feedback joins it; otherwise it opens the next user
 * turn. Either way the user/assistant alternation providers require holds.
 */
export function appendUserFeedback(conversation: ClineStorageMessage[], text: string): void {
    const block = { type: "text", text } as ClineTextContentBlock
    const lastIndex = conversation.length - 1
    const lastMessage = conversation[lastIndex]
    if (lastMessage?.role === "user" && Array.isArray(lastMessage.content)) {
        conversation[lastIndex] = { ...lastMessage, content: [...lastMessage.content, block] }
        return
    }
    conversation.push({ role: "user", content: [block] })
}

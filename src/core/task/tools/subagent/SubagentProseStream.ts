import { ReplyStream } from "@core/assistant-message/ReplyStream"
import { assistantProse } from "@core/task/executors/provider/service/XmlToolPreview"

/**
 * Turns a subagent reply that grows chunk by chunk into the prose its activity shows.
 *
 * Activity events append deltas, and a delta once shown cannot be withdrawn, so
 * tool markup never leaves this stream: a call written as XML is an invocation,
 * not something the subagent said, and a trailing tag that may still open one is
 * held back until the parser can tell which it is.
 */
export class SubagentProseStream {
    private readonly reply = new ReplyStream()

    /** Accept only newly received text, never the accumulated reply. */
    append(delta: string): string {
        return this.reply.append(delta)
    }

    /** The complete prose of a finished reply. */
    static final(reply: string): string {
        return assistantProse(reply)
    }
}

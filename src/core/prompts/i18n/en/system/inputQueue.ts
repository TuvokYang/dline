// English InputQueue delivery prompts — key-value pairs only, no code logic.

const prompts: Record<string, string> = {
    auxiliaryAlignmentV1:
        "The following message was sent by the user while work was in progress and is now part of the current conversation. " +
        "Its content governs what it asks for, not the task you were already carrying out. " +
        "Keep the current task goal, the unfinished work and its order in force. " +
        "Reply to it with working_respond, then fold its request into that order and resume the unfinished work. " +
        "When TODO tracking is active, you MUST update it immediately if this message changes the work, acceptance criteria or order. Use the approved list-change process for structural changes; keep the list unchanged for clarifications it already covers. " +
        "Change, cancel, or replace the main task only when the user explicitly asks you to. " +
        "Hand control back with a TURN-END tool only when it requires a major decision or asks you to stop.",
}

export default prompts

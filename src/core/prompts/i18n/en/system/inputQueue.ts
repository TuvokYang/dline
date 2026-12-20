// English InputQueue delivery prompts — key-value pairs only, no code logic.

const prompts: Record<string, string> = {
    auxiliaryAlignmentV1:
        "Each message below was sent by the user while work was in progress. Address them in order with working_respond. " +
        "For questions or discussion, reply promptly and continue the current task without interrupting it. " +
        "For corrections, immediately revise the affected approach and plan before continuing. " +
        "Queue new requests after existing work. Complete items one at a time without skipping unfinished work. " +
        "If the user explicitly asks to do something first, move only that item ahead, then resume all other unfinished items in their original order. " +
        "When TODO tracking is active, immediately add new work and reflect corrections, revised acceptance criteria and priorities in the list before proceeding. Use the approved list-change process for structural changes. Keep the list unchanged for clarifications it already covers. " +
        "Change, cancel or replace the main task only on explicit request. Hand control back with a TURN-END tool only for a necessary user decision or an explicit request to stop or answer instead of continuing.",
}

export default prompts

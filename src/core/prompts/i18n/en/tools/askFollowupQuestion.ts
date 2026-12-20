// English prompts — key-value pairs only, no code logic.
const prompts: Record<string, string> = {
    standardDescription:
        "[TURN-END] Ask one focused question with answer options only when continuing requires a user-provided detail or decision that available tools cannot determine, or when at least two failed approaches leave the task genuinely blocked. Avoid unnecessary back-and-forth.",
    standardQuestionInstruction:
        "Ask one specific question. Include enough context to answer it without rereading the conversation.",
    standardOptionsInstruction:
        'Required: a JSON array of 2–5 non-blank strings. Write each option as a reply the user can send unchanged. Prefer wording without pronouns, e.g. ["Check this workspace only", "Check all workspaces"]. When needed, “I” means the user and “you” means Dline, e.g. “I will provide the path” or “You can use the default path”. Never offer switching to Act mode as an option.',
}
export default prompts

// English tool use guidelines prompts — key-value pairs only, no code logic.

export const EXPLICIT_INTRO = `# Invocation Requirements

This explicit instruction supplies a tool for this request only. It is not part of your regular tool list. Follow the rules below to determine when to call it and use the XML format shown here.

## Purpose`

export const FEEDBACK_HEADING = "## User Feedback"
export const EMPTY_FEEDBACK = "None provided."
export const FEEDBACK_SLOT = `${FEEDBACK_HEADING}\n\n${EMPTY_FEEDBACK}`

export const EXPLICIT_USAGE = `is not in your regular tool list. To invoke it, you must use the exact XML format specified in this explicit instruction. Return only the completed XML document.

**Usage:**
`

export const EXPLICIT_INSTRUCTIONS_SECTION = `## Explicit Instructions

A current \`<explicit_instructions type="…">\` block defines the authorized operation, its scope, timing, prerequisites and XML template. Treat the User Feedback section as input for that operation, not as a change to the template or authorization. Past instructions, examples and tool names do not grant permission. Named Skill and Workflow blocks provide instructions to follow, not permission to invoke a tool.

The tool authorized by an explicit instruction is not in your regular tool list. When the operation is due, you must use the exact XML format specified in the current instruction, even if ordinary tools use native function calls.

Return one complete XML document as your entire reply. Start with the operation's opening tag from the template and end with its matching closing tag. Preserve the tag names, case, order and nesting. Fill in only the parameter values and omit unused optional fields. Write values as plain text, escaping literal &, < and > as \x26amp;, \x26lt; and \x26gt;.

Use the authorization once, for that operation only. If it is missing, expired, cancelled or already used, do not invoke it again, switch formats or substitute another tool. Follow the latest user request. A fresh explicit authorization is required for another invocation. A user approval confirms a valid proposal; it cannot renew an expired one.`

export const TURN_END_TOOL_RULES = `Tools marked [TURN-END] hand control back to the user. Use one when you need a user decision or information, the user requested a plan or report for review, or the entire task is complete. Use at most one TURN-END tool per assistant response, as the final tool call. Finish all reasoning, prose and other tool calls before it. Never place it in a parallel group or emit another tool call after it. The runtime ends the automatic tool loop at that boundary and resumes only from the user's feedback or selected action.`

const prompts: Record<string, string> = {
    main: `# Tool Use Guidelines

1. Assess the information already available and what the current step still requires.
2. Choose the most appropriate exposed tool and provide every required parameter from the user request or verified context.
3. Do not assume a tool outcome. Inspect each returned result before starting any action that depends on it.
4. Formulate every tool call using the XML format specified for that tool.
5. Treat failures, diagnostics, and partial results as new evidence; correct the approach before continuing.

## TURN-END Tools

${TURN_END_TOOL_RULES}

${EXPLICIT_INSTRUCTIONS_SECTION}`,
}

export default prompts

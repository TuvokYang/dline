// English prompts — key-value pairs only, no code logic.
const prompts: Record<string, string> = {
    mcpDescription:
        "Load detailed read-only metadata and the input schema for one advertised MCP tool. Loading does not execute the MCP tool; call use_mcp_tool separately when execution is required.",
    skillDescription:
        'Load the full instructions for one advertised Skill. Call this tool once with the exact Skill name, then follow the returned instructions directly for the current task. Do not reload a Skill already supplied in a `<skill name="…" desc="…">` block.',
    workflowDescription:
        'Load the full procedure for one advertised Workflow. Call this tool once with the exact Workflow name, then follow the returned steps in order. Do not reload a Workflow already supplied in a `<workflow name="…" desc="…">` block.',
    mcpNameInstruction: "The exact advertised MCP tool name whose metadata and input schema should be loaded.",
    skillNameInstruction: "The exact advertised Skill name whose full instructions should be loaded.",
    workflowNameInstruction: "The exact advertised Workflow name whose full procedure should be loaded.",
}
export default prompts

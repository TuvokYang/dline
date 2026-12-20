// English tool use index prompts — key-value pairs only, no code logic.

export const COMMAND_USE_POLICY = `Use the dedicated tool whenever one covers the operation. Do not use execute_command or a script instead unless the user explicitly authorizes that substitution for the specific operation in the current task. If the dedicated file tools cannot complete a file operation, explain the limitation and ask before falling back to a command or script.

Use execute_command for necessary in-scope project commands without asking for separate permission to use the command tool. This includes local tests, builds, lint, type checks, and a repository's documented command for refreshing expected generated test artifacts. Inspect what the command actually does, follow its calling rules, and set requires_approval according to its effects. Permission to use the command tool does not authorize additional side effects or remove any required approval.`

const prompts: Record<string, string> = {
    main: `TOOL USE

You have access to a set of tools. Follow each tool's calling and approval rules.
@PARALLEL_TOOL_POLICY@
Tool results arrive after execution. Do not assume outcomes; dependent actions must wait for the results they depend on.

You MUST use read_file, search_files, list_files, list_code_definition_names, and find_references for reading and searching files. You MUST use replace_in_file and write_to_file for creating and editing files. These dedicated tools make the intended paths, read scope, and modification boundary explicit, keeping the work reviewable and reducing unintended changes.

${COMMAND_USE_POLICY}

EVERY response must include at least one tool call, except when an \`<explicit_instructions>\` block defines a different response format. Choose the proper tool for each situation:
- Standalone conversation or questions that should hand control back to the user: qna_respond
- Stating what you are doing and why before tool calls, answering a message the user sent during the work, or acknowledging a correction: working_respond, then continue with an actual work tool in the same turn
- Presenting a complete implementation or design plan: make_plan (in ACT MODE, only when explicitly requested by the user)
- Technical report or structured analysis: generate_report
- Final task completion: attempt_completion
- Reporting a completed phase or batch of work: phase_report

@TOOL_USE_FORMATTING_SECTION@

@TOOLS_SECTION@

@TOOL_USE_EXAMPLES_SECTION@

@TOOL_USE_GUIDELINES_SECTION@`,
    subagent: `TOOL USE

You have access to the tools exposed for this subagent run. Each tool descriptor is the source of truth for its parameters, behavior, and output.

Tool results arrive after execution. Do not assume outcomes; dependent actions must wait for the results they depend on.

EVERY response must include at least one tool call. Plain text never ends a subagent run; finish only as the subagent completion protocol specifies.

Treat tool results as evidence. If a result differs from your expectation, adjust the approach rather than continuing from the assumption.`,
}

export default prompts

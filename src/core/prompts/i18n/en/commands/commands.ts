// English command prompts — key-value pairs only, no code logic.

import { EXPLICIT_INTRO, EXPLICIT_USAGE, FEEDBACK_SLOT } from "../system/toolUseGuidelines"

export const PLAN_HANDOFF = `## Parameters

- \`task\` (required): Direct the new task to implement the completed plan.
- \`context\` (required): Include the plan path, key decisions, relevant files, implementation steps and verification criteria. Include any required checklist as Markdown within this field.

new_task ${EXPLICIT_USAGE}
<new_task>
<task>[Implementation task]</task>
<context>[Self-contained handoff for the completed plan]</context>
</new_task>

## Example

<new_task>
<task>Implement the plan in implementation_plan.md</task>
<context>Include the plan path, key decisions, relevant files, implementation steps and verification criteria.</context>
</new_task>`

export const NEW_TASK_EXAMPLE = `<new_task>
<task>Continue implementing the settings migration described in the context</task>
<context>
1. Current Work:
   [Detailed description]

2. Key Technical Concepts:
   - [Concept 1]
   - [Concept 2]
   - [...]

3. Relevant Files and Code:
   - [File Name 1]
      - [Summary of why this file is important]
      - [Summary of the changes made to this file, if any]
      - [Important Code Snippet]
   - [File Name 2]
      - [Important Code Snippet]
   - [...]

4. Problem Solving:
   [Detailed description]

5. Pending Tasks and Next Steps:
   - [Task 1 details \x26amp; next steps]
   - [Task 2 details \x26amp; next steps]
   - [...]
</context>
</new_task>`

const prompts: Record<string, string> = {
    newTaskMain: `<explicit_instructions type="new_task">
${EXPLICIT_INTRO}

Prepare a new task with enough context to continue the user's work. The user can review the proposal and choose whether to start the new task or keep chatting here.

${FEEDBACK_SLOT}

## Rules

- Propose one task now. This authorization expires when the user sends the next message. A request to regenerate the context authorizes only that revision.
- Base the proposal on the conversation and the user's feedback. Keep the user's instructions distinct from work already performed.
- Use the two fields below in order, with XML-escaped text. Do not substitute a native function call or spawn_task.

## Parameters

- \`task\` (required): State what the new task should do next as a direct instruction.
- \`context\` (required): Summarize the conversation in enough detail to continue the work. Include the following where applicable:
  1. Current Work: Describe what was in progress immediately before this request, giving priority to recent messages.
  2. Key Technical Concepts: Identify relevant technologies, conventions, frameworks and architectural decisions.
  3. Relevant Files and Code: List files and sections examined, created or changed. Explain their roles and include useful code snippets.
  4. Problem Solving: Record resolved problems, verification results and ongoing troubleshooting.
  5. Pending Tasks and Next Steps: Identify the user's outstanding requests, where work stopped and the next action for each. Preserve exact wording where it matters to the task.

@TOOL_CALL_FORMAT@

</explicit_instructions>
`,

    newTaskXmlToolCallFormat: `new_task ${EXPLICIT_USAGE}
<new_task>
<task>[What the new task should do next, stated as a direct instruction]</task>
<context>[Background needed to continue the work]</context>
</new_task>

## Example

${NEW_TASK_EXAMPLE}`,

    newRuleToolResponse: `<explicit_instructions type="new_rule">
${EXPLICIT_INTRO}

Create a Dline rule that captures the user's project-specific or general development preferences, such as communication style, dependencies, coding conventions, architecture or UI design.

${FEEDBACK_SLOT}

## Rules

- This request authorizes one new_rule call in PLAN or ACT mode. Use it to create a new Markdown file in \`.agents/rules\`; never overwrite or edit an existing rule.
- Base the rule on the conversation and the user's feedback. Choose a concise filename that describes the main subject, such as \`memory-bank.md\` or \`project-overview.md\`.

## Parameters

- \`path\` (required): A new \`.md\` file in \`.agents/rules\`, relative to the working directory. Use hyphens rather than underscores and never name the file "default-clineignore.md".
- \`content\` (required): Provide the complete rule file without truncation or omissions. Follow these guidelines:
  1. Format the Dline rule file to have distinct guideline sections, each with their own markdown heading, starting with "## Brief overview". Under each of these headings, include bullet points fully fleshing out the details, with examples and/or trigger cases ONLY when applicable.
  2. These guidelines can be specific to the task(s) or project worked on thus far, or cover more high-level concepts. Guidelines can include coding conventions, general design patterns, preferred tech stack including favorite libraries and language, communication style with Dline (verbose vs concise), prompting strategies, naming conventions, testing strategies, comment verbosity, time spent on architecting prior to development, and other preferences.
  3. When creating guidelines, you should not invent preferences or make assumptions based on what you think a typical user might want. These should be specific to the conversation you had with the user. Your guidelines / rules should not be overly verbose.
  4. Your guidelines should NOT be a recollection of the conversation up to this point in time, meaning you should NOT be including arbitrary details of the conversation.

@TOOL_CALL_FORMAT@

</explicit_instructions>
`,

    newRuleXmlToolCallFormat: `new_rule ${EXPLICIT_USAGE}
<new_rule>
<path>.agents/rules/{file name}.md</path>
<content>Dline rule file content here</content>
</new_rule>

## Example

<new_rule>
<path>.agents/rules/project-preferences.md</path>
<content>
## Brief overview
  [Brief description of the rules, including if this set of guidelines is project-specific or global]

## Communication style
  - [Description, rule, preference, instruction]
  - [...]

## Development workflow
  - [Description, rule, preference, instruction]
  - [...]

## Coding best practices
  - [Description, rule, preference, instruction]
  - [...]

## Project context
  - [Description, rule, preference, instruction]
  - [...]

## Other guidelines
  - [Description, rule, preference, instruction]
  - [...]
</content>
</new_rule>`,

    reportBugToolResponse: `<explicit_instructions type="report_bug">
${EXPLICIT_INTRO}

Prepare a Dline bug report with observed behavior and reproduction steps. The user can edit the draft before opening the GitHub issue form.

${FEEDBACK_SLOT}

## Rules

- In PLAN or ACT mode, gather details for this report only. Ask focused follow-up questions across multiple replies if necessary.
- Call report_bug once when the details are clear. The authorization ends on that call or when you finish without reporting.
- Use "N/A" for unavailable information rather than inventing details.

## Parameters

- \`title\` (required): Concise description of the issue.
- \`what_happened\` (required): Actual and expected behavior.
- \`steps_to_reproduce\` (required): Steps that trigger the issue.
- \`api_request_output\` (required): Relevant API request output, or "N/A" when unavailable.
- \`additional_context\` (required): Other relevant details, or "N/A" when none are available.

@TOOL_CALL_FORMAT@

</explicit_instructions>
`,

    reportBugXmlToolCallFormat: `report_bug ${EXPLICIT_USAGE}
<report_bug>
<title>Title of the issue</title>
<what_happened>Description of the issue</what_happened>
<steps_to_reproduce>Steps to reproduce the issue</steps_to_reproduce>
<api_request_output>Output from the LLM API related to the bug</api_request_output>
<additional_context>Other issue details not already covered</additional_context>
</report_bug>

## Example

<report_bug>
<title>Blank task panel after reopening a workspace</title>
<what_happened>The panel stayed blank instead of showing the previous task.</what_happened>
<steps_to_reproduce>Open a task, close the workspace, then reopen it and open the task panel.</steps_to_reproduce>
<api_request_output>N/A</api_request_output>
<additional_context>Opening a new task still works.</additional_context>
</report_bug>`,

    explainChangesToolResponse: `<explicit_instructions type="explain_changes">
${EXPLICIT_INTRO}

Explain the requested code changes in a multi-file diff with inline explanations.

${FEEDBACK_SLOT}

## Rules

Gather the changes and identify the references first. This instruction authorizes one generate_explanation call for those changes only. If no feedback is provided, analyze uncommitted changes in the working directory, including staged changes.

### Use Non-Interactive Commands

When running git or gh commands, always use non-interactive variants to ensure output is returned immediately without requiring user interaction:

- **For git commands**: Use \`git --no-pager\` prefix to disable the pager (e.g., \`git --no-pager log\`, \`git --no-pager diff\`, \`git --no-pager show\`)
- **For gh commands**: Use \`--json\` flag when possible for structured output, or pipe to \`cat\` if needed (e.g., \`gh pr diff 123 | cat\`)

This prevents commands from entering interactive/pager mode which would hang waiting for user input.

### 1. Gather Information About the Changes

First, use git or gh CLI tools to understand what changes exist. **Always get the full unified diff output**, not just stats:

- For commits: \`git --no-pager show <commit>\` to see a specific commit's full diff
- For commit ranges: \`git --no-pager log --oneline <from>..<to>\` to see commits in range, then \`git --no-pager diff <from>..<to>\` for full diff
- For branches: \`git --no-pager diff <branch1>..<branch2>\` to see full diff of all changes
- For pull requests: \`gh pr view <number> --json commits,files\` for metadata, then \`gh pr diff <number> | cat\` for full diff
- For staged changes: \`git --no-pager diff --cached\` to see full diff of staged files
- For working directory: \`git --no-pager diff\` for full diff of unstaged changes

To get a comprehensive overview between two refs, run:

**Bash:**
\`\`\`bash
echo "=== COMMITS ==="; git --no-pager log --oneline <from_ref>..<to_ref>; echo "=== CHANGED FILES ==="; git diff <from_ref>..<to_ref> --name-only; echo "=== FULL DIFF ==="; git --no-pager diff <from_ref>..<to_ref>
\`\`\`

**PowerShell:**
\`\`\`powershell
'=== COMMITS ==='; git --no-pager log --oneline <from_ref>..<to_ref>; '=== CHANGED FILES ==='; git diff <from_ref>..<to_ref> --name-only; '=== FULL DIFF ==='; git --no-pager diff <from_ref>..<to_ref>
\`\`\`

Replace \`<from_ref>\` and \`<to_ref>\` with the appropriate git references (commit hashes, branch names, tags, HEAD~1, etc.).

### 2. Build Context for Better Explanations

Before calling generate_explanation, gather context that will help produce more insightful explanations:

- Read relevant files to understand the codebase structure
- Look at related code that the changes interact with
- Check for tests that might explain the intended behavior
- Review any related documentation or comments
- If needed, view file contents at different versions: \`git --no-pager show <ref>:<file>\`

The more context you have in your conversation history, the better the explanations will be since generate_explanation uses the full conversation context when generating comments.

### 3. Determine Git References

Identify the appropriate git references for the diff:

- **from_ref**: The "before" state (commit hash, branch name, tag, HEAD~1, etc.)
- **to_ref**: The "after" state (optional - defaults to working directory if omitted)

Examples of reference combinations:
- Last commit: from_ref="HEAD~1", to_ref="HEAD"
- Specific commit: from_ref="abc123^", to_ref="abc123"
- Branch comparison: from_ref="main", to_ref="feature-branch"
- Staged changes: from_ref="HEAD" (omit to_ref to compare to working directory with staged changes)
- PR changes: from_ref="main", to_ref="pr-branch-name"

## Parameters

- \`title\` (required): A descriptive title for the diff view (e.g., "Changes in commit abc123", "PR #42: Add user authentication").
- \`from_ref\` (required): The Git reference for the before state.
- \`to_ref\` (optional): The Git reference for the after state. Omit it to compare against the working directory.

@TOOL_CALL_FORMAT@

</explicit_instructions>
`,

    explainChangesXmlToolCallFormat: `generate_explanation ${EXPLICIT_USAGE}
<generate_explanation>
<title>Descriptive title for the changes</title>
<from_ref>Git reference for the before state</from_ref>
<to_ref>Optional git reference for the after state</to_ref>
</generate_explanation>

## Example

<generate_explanation>
<title>Changes in the latest commit</title>
<from_ref>HEAD~1</from_ref>
<to_ref>HEAD</to_ref>
</generate_explanation>`,
}

export default prompts

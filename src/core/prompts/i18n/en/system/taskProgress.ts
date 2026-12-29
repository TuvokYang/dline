// English task progress prompts — key-value pairs only, no code logic.
import { CHECKLIST_FORMAT } from "./focusChain"

const prompts: Record<string, string> = {
    standardFused: `# TODO LIST MANAGEMENT

For multi-step work, follow the stored checklist in \`environment_details\` one item at a time, in order. You MUST keep it current whenever the task changes. Do not wait for a reminder, a phase report or the end of the task.

## Initialize the List

Cover the agreed scope in execution order. Each item names a specific outcome and what will show it is done. Split work that can be accepted independently: do not hide several results under “Implement the feature” or “Test everything”. Group edits, files and commands that serve one result. Do not create an item per file, tool call or tiny edit.

Use a complete \`task_progress\` only for the first list or a genuinely new phase after all stored items are checked. ${CHECKLIST_FORMAT} You may include verified completed items. If the initial list was not saved, retry the complete list, not an incremental update. Example:

\`\`\`markdown
# Save workspace settings
## Editing
- [ ] Keep unsaved edits visible during refresh
- [ ] Restore saved values after reopening the workspace
## Recovery
- [ ] Verify a failed save preserves the draft for retry
\`\`\`

## Update Progress

A tool's \`task_progress\` applies only if the call succeeds. For \`execute_command\`, only a confirmed zero exit counts; handing off a running command to the background does not update the list. After a failure, refusal, cancellation or partial result, check the stored list and resend only verified updates that are still missing.

When the current item changes or an outcome is complete, you MUST update \`task_progress\` on the next tool that supports it. Mark an item complete only after confirming its outcome, never on starting work or while its required check is pending. Send exact newly completed lines in order, optionally followed by one exact current unchecked line. Do not skip unfinished items.

For example, after confirming refresh preserves edits and starting the reopen check:

\`\`\`markdown
- [x] Keep unsaved edits visible during refresh
- [ ] Restore saved values after reopening the workspace
\`\`\`

After confirming saved values survive reopening, report only the new completion:

\`\`\`markdown
- [x] Restore saved values after reopening the workspace
\`\`\`

When starting the retry check, the current item can be sent alone:

\`\`\`markdown
- [ ] Verify a failed save preserves the draft for retry
\`\`\`

Send \`task_progress\` as its own parameter. Omit it when nothing changed. Never repeat the full list, headings, previously checked items or unrelated unchecked items in an incremental update. Blank values and empty checkboxes do not count. Do not narrate the checklist edit.

## Change the Structure

When the user changes scope, deliverables, acceptance criteria or order, or you discover a missing independent result, reconcile the list immediately. If an unfinished list needs items added, removed, renamed, split, reordered or regrouped, you MUST use \`change_todo_list\` to request approval before doing the changed work. Preserve valid completions and outstanding work. Follow the stored list until the replacement is approved. Never rewrite it via \`task_progress\` or mark obsolete items done. A clarification within an existing outcome does not require a new item.

For example, if the user also requests a conflict warning before retry, propose this complete \`new_plan\` through \`change_todo_list\`, not an incremental update:

\`\`\`markdown
# Save workspace settings
## Editing
- [x] Keep unsaved edits visible during refresh
- [x] Restore saved values after reopening the workspace
## Recovery
- [ ] Warn before overwriting a newer workspace value
- [ ] Verify a failed save preserves the draft for retry
\`\`\`

## After the last item

Compare the result with the latest user request and the Objective. If work remains, start the next checklist and continue. If only the user can unblock progress, ask one focused question. Hand back a plan or report only when requested. Use \`attempt_completion\` only when the entire task is complete and verification is consistent.`,

    paramInstruction: `To start the first list or a new phase after all items are complete, send # Title, ## Section and items with at least one unchecked. Otherwise send only exact newly completed items and at most one exact current item, which can appear alone. Omit if unchanged. Never change an unfinished list's structure here.`,
}

export default prompts

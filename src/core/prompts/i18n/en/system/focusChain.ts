const prompts: Record<string, string> = {
    initial: `# TODO LIST CREATION REQUIRED

ACT MODE is active. In the next tool call that supports \`task_progress\`, create the initial TODO list with a \`# Title\`, optional \`## Section\` headings, and at least one non-empty \`- [ ]\` item.

Name one verifiable result per item. Separate independent outcomes, not the files or commands needed to achieve each one.

After creation:
- Update as soon as work advances or the task changes; do not wait for a reminder.
- Follow the stored item text and order exactly.
- Report only newly completed exact \`- [x]\` items. You may also report one exact \`- [ ]\` item, either by itself to identify the current work or after completed items to identify the next work.
- Use \`change_todo_list\` with user approval to change the list structure.
- The full TODO list is shown in \`environment_details\`.`,

    listInstructionsRecommended: `
Create the initial TODO list through \`task_progress\`. Pass the complete list once, with a \`# Title\`, optional \`## Section\` headings, and at least one non-empty \`- [ ]\` item. Afterward, report only exact existing items whose completion state or current-work selection changed.

Use one item per independently verifiable outcome, not one broad phase or one item per file. Example:
\`\`\`
# Save workspace settings
- [ ] Keep unsaved edits visible during refresh
- [ ] Restore saved values after reopening the workspace
- [ ] Verify a failed save preserves the draft for retry
\`\`\`

After confirming the first result and starting the next:
\`\`\`
- [x] Keep unsaved edits visible during refresh
- [ ] Restore saved values after reopening the workspace
\`\`\`

If the task changes, update immediately. Use \`change_todo_list\` for structural changes to an unfinished list.`,

    progressUpdateWhenSupported:
        "# TODO LIST UPDATE: When the current work or completion state changes, you MUST send the exact update on the next tool that supports task_progress. Do not wait for a reminder. Tools without this parameter remain valid.",

    progressCheck: `<focus_chain_reminder kind="progress">Check for verified outcomes that are not yet marked complete. Strongly prefer including the exact task_progress update with your next tool call that supports it. If nothing changed, omit the parameter and continue working. Never mark unfinished work complete just to satisfy this reminder.</focus_chain_reminder>`,

    slowItem: `<focus_chain_reminder kind="slow_item">@MINUTES@-minute check-in on the current TODO: Is progress on track? If so, skip the report and keep moving. If progress has slowed, use phase_report to briefly explain the cause and your next step. If a self-imposed requirement is causing the delay, drop it, revisit the user's earlier requests and project conventions, and choose a faster approach. Continue working in the same turn.</focus_chain_reminder>`,

    reminder: `
Use \`task_progress\` only when completion state or the current work changes:
- Report newly completed items as exact \`- [x]\` lines from the stored list.
- You may report exactly one existing \`- [ ]\` item by itself to identify the current work.
- When reporting completed items, you may append exactly one existing \`- [ ]\` item to identify the next current work.
- Omit \`task_progress\` when neither completion state nor current work changed.
- Complete items in strict order. When the task changes, you MUST reconcile the list immediately. If scope or order requires a structural change, request approval with \`change_todo_list\` before the changed work. Preserve valid completions and pending outcomes.`,

    planModeReminder: `# TODO LIST (RECOMMENDED IN PLAN MODE)

When presenting a finalized plan through \`make_plan\`, create a TODO list with a \`# Title\` and at least one non-empty unchecked item only if no list exists or the old list is fully complete. Otherwise send only a legal incremental update, or omit task_progress if nothing changed.
Changing an unfinished list's structure still requires \`change_todo_list\` and user approval.

@REMINDER@`,

    recommended: `# TODO LIST RECOMMENDED

When starting a multi-step task, create a TODO list through \`task_progress\` with a \`# Title\`, optional \`## Section\` headings, and at least one non-empty \`- [ ]\` item.

@LIST_INSTRUCTIONS_RECOMMENDED@`,

    apiRequestCount: `# TODO LIST NEEDED

@API_REQUEST_COUNT@ API requests have been made without a TODO list. Create one in the next tool call that supports \`task_progress\`.

@REMINDER@`,

    completed: `
All @TOTAL_ITEMS@ items in the current TODO list are complete. This closes the tracked phase; it does not by itself establish that the user's full task is complete.

Compare the completed phase with the latest user request and the Objective:
- If work remains to satisfy the user's request, create a new complete checklist for the next phase and continue.
- If progress depends on a decision only the user can make, ask one focused question.
- If the user explicitly requested a plan or report for review, use the corresponding tool when it is ready.
- Use attempt_completion when the entire current task is complete and the relevant verification is consistent.`,

    loadingFailed:
        "TODO update unavailable: the existing checklist or history could not be read. It has not been replaced. Resolve the storage error before reporting TODO changes; other task work can continue.",
    persistenceFailed:
        "TODO update failed: the checklist could not be saved. The previous committed checklist is unchanged. Retry the update after resolving the storage error.",
    archiveFailed:
        "The new TODO list was saved, but the previous checklist could not be archived. Its history may be incomplete.",
    ignoredCompletionProgress:
        "Warning: attempt_completion does not support task_progress. The parameter was ignored. Submit TODO updates with a supported tool before attempting completion.",
    tamperingRejected: `TODO list update rejected. The submitted \`task_progress\` changes the stored list structure while unchecked items remain. Continue from the stored TODO list and report only exact existing items whose completion state or current-work selection changed. Use \`change_todo_list\` with user approval to change the structure.`,
    titleRequired: `TODO list update rejected. A complete checklist requires a top-level \`# Title\`. \`## Section\` headings are optional and cannot replace the title.`,
    uncheckedItemRequired: `TODO list update rejected. A new complete checklist requires at least one non-empty \`- [ ]\` item. A checklist containing only completed items does not start a new work phase.`,
    skipOrderRejected: `TODO list update rejected. Complete items in order. You marked a later item complete while an earlier item remains unchecked. This is the second order violation, so the update was not applied.

Complete these items FIRST (in order):
@EXAMPLES@

To change the order, use change_todo_list to get user authorization. Continue reporting progress via task_progress parameter.`,
    skipOrderWarning: `TODO list warning. You marked a later item complete while an earlier item remains unchecked. The update was accepted once; the next order violation will be rejected. Use \`change_todo_list\` with user approval if the order must change.`,
    itemMismatchRejected: `TODO list update rejected. The submitted completed items do not match the stored TODO list; the committed checklist is unchanged.

Unmatched items:
@UNMATCHED_ITEMS@

Expected format (use EXACT text from the checklist):
@EXAMPLES@

Complete items in strict order FIRST. If the plan needs to change, use change_todo_list to get user authorization.`,
    inProgressMismatchRejected: `TODO list update rejected. The submitted current item (\`- [ ]\`) does not match the stored TODO list. Use exact item text.

Expected items (copy ONE exactly):
@EXAMPLES@

Complete items in strict order FIRST. If the plan needs to change, use change_todo_list.`,
    allCompletedAlready: `TODO list update rejected because all stored items are already complete. Compare the completed phase with the user's full Objective. If work remains to satisfy the request, create the next checklist and continue; use \`attempt_completion\` when the entire task is complete and verified.`,
    attemptCompletionBlocked: `ATTEMPT_COMPLETION BLOCKED — The TODO list still has unchecked items.

The current checklist is shown above in environment_details. Continue by:
1. Finishing the remaining \`- [ ]\` items in strict order
2. Reporting each completed item through task_progress with its exact text
3. Rechecking the user's full Objective after the checklist is complete

For phase summaries, use phase_report; it never waits for the user. Do not use another tool to bypass this completion gate.

If the plan genuinely needs to change, use change_todo_list to request user approval.`,

    focusChainChangeAsk: `Dline wants to update the current TODO list. Review the proposed items and approve or deny them.`,

    focusChainCheckCompletion: `The TODO list was not changed. Checked items must actually be complete. Verify them, then call change_todo_list again with the complete list.`,

    focusChainKeepCompleted: `The TODO list was not changed. Keep every completed item checked with its original text.`,

    focusChainChangeStale: `The update was not applied. Review the current TODO list before submitting an updated plan.`,

    focusChainChangeApproved: `The TODO list has been updated with the approved items.`,

    focusChainChangeDenied: `The TODO list change was denied. Continue with the current TODO list.`,

    focusChainChangeMissing: `The proposed TODO list needs a top-level \`# Title\` and at least one non-empty \`- [ ]\` or \`- [x]\` item.`,

    focusChainChangeNoItemsApproved: `No TODO items were approved. The current TODO list remains unchanged.`,

    focusChainChangeToolDescription: `Request user approval to update the current TODO list. Preserve every completed item exactly. Checked items must actually be complete. Only approved changes are applied.`,

    focusChainChangeNewPlanInstruction: `The complete proposed TODO list with # Title and optional ## Section headings. Use one item per verifiable outcome. Example: "# Workspace settings\n- [x] Preserve edits during refresh\n- [ ] Warn before overwriting a newer value"`,

    focusChainChangeNewPlanNativeInstruction: `The complete proposed TODO list with a # Title, optional ## Section headings, and at least one non-empty item. Preserve valid completions and pending work. Split independent outcomes, not individual file edits.`,

    focusChainChangeReasonInstruction: `The reason for changing the current plan. This helps the user understand why the change is needed.`,

    focusChainChangeReasonNativeInstruction: `The reason for changing the current plan.`,

    main: `TODO LIST MANAGEMENT

Tools that expose \`task_progress\` can create or update the TODO list shown in \`environment_details\`.

- Create the initial list once with a \`# Title\`, optional \`## Section\` headings, and at least one non-empty \`- [ ]\` item.
- During work, report exact newly completed items and at most one exact current \`- [ ]\` item; the current item may be sent by itself.
- Omit \`task_progress\` when neither completion state nor current work changed. Blank or structurally empty values do not update the list.
- Do not add, remove, rename, reorder, regroup, or repeat the full list while unchecked items remain.
- Use \`change_todo_list\` with user approval to change the list structure.
- Complete items in strict order. \`attempt_completion\` remains blocked until every TODO item is \`[x]\`.

See Updating Task Progress for the lifecycle and examples.`,
}

export default prompts

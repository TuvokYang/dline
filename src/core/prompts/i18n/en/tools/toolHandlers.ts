// English tool handler error/prompt messages — key-value pairs only, no code logic.

import { EXPLICIT_INTRO, EXPLICIT_USAGE, FEEDBACK_HEADING } from "../system/toolUseGuidelines"

// The general heading is shared with the initial proposal; only this purpose identifies a revision.
export const REVISION_HEADER = `<explicit_instructions type="new_task">
${EXPLICIT_INTRO}

Revise the previous proposal for the user's review. No new task was created.`

const prompts: Record<string, string> = {
    toolDenied: "The user denied this operation.",
    commandNotStarted:
        "Command not executed. VS Code shell integration was not ready. Check the terminal configuration or have the user select Background Exec for future commands.",
    commandUnverified:
        "Command completion could not be verified because no exit code was reported. Check its effects before retrying; it may still be running.",
    commandInterrupted: "Command tracking was interrupted. Verify the command's effects before retrying.",
    commandOutputIncomplete: "Captured command output is incomplete.",
    commandSucceeded: "Command executed successfully (exit code 0).",
    commandFailed: "Command failed with exit code @EXIT_CODE@.",
    commandSignalled: "Command terminated by signal @SIGNAL@.",
    generationLoopWarning:
        "The previous reply repeated @CHANNEL@ without adding new information, so it was stopped. Do not continue that repetition. Resume the original task from its current facts and take the next concrete step.",
    generationLoopChannelText: "the same text",
    generationLoopChannelReasoning: "the same reasoning",
    awayActive:
        "Away Mode is active. Continue the user's task using the decisions and permissions already given in this conversation. Choose routine implementation details yourself and perform necessary in-scope project work, including local commands and verification, without asking again. Call a work tool, not a plain-text status reply. The user cannot answer questions, plans or reports now. Respect explicit limits and tool restrictions. Access outside the workspace still needs explicit authorization, including through commands. If a step genuinely needs a new decision, continue independent work first. Never repeat a blocked request or a finished check to stay busy. Complete only after verifying the requested outcome.",
    awaySubagents:
        "Available subagents may help with independent research or review within their advertised capabilities and the task scope.",
    awayExited:
        "Away Mode has ended. Disregard the earlier Away Mode directions to proceed without user input. Follow the normal task rules and interaction requirements again, including asking the user when those rules require a decision.",
    awayFeedback:
        "The user is away and trusts your judgment. Use the project's code, conventions and the user's earlier preferences to decide and continue the next necessary step. Stay within the authorized task and the agreed plan. Do not add unrelated work or substantially change direction. When subagents are available and permitted, use independent reviews to check the approach and the finished work. Do not repeat or rephrase the question, switch to another hand-back tool, or reply in plain text. This notice grants no new permissions.",
    awayAskTimeout: "The user has not responded.",
    awayCommandTimeout:
        "The user is away. No approval response was received before the deadline. The command did not run. Reassess whether approval is necessary based on the command's actual effects. For routine operations inside the workspace that the user has already authorized and that are necessary to continue this task, default to requires_approval=false. Do not delete files outside the project, access external secrets or private data, or perform other operations that require additional permission. Never bypass a restriction by changing the flag. If approval is still required, leave that step pending and continue other authorized work.",
    interruptedCommand:
        "This command was interrupted while waiting for a decision and was not executed. Reassess the current task before proposing further work.",
    interactionFeedbackRecorded: "The user response was received. Its content follows this tool result.",
    toolError: "The tool execution failed with the following error:\n<error>\n@ERROR@\n</error>",
    explicitRefusal:
        "Explicit-only tool '@TOOL_NAME@' was rejected: @CODE@. This invocation did not run. Do not retry it, change formats, or substitute another tool. Follow the latest user request. A new invocation requires fresh explicit authorization.",
    nativeMarkupFailure:
        "No complete tool call was recognized. Use native function calls for listed tools. Only for a currently authorized explicit XML operation, write the exact XML directly as the entire reply, with all tags closed. Do not repeat an expired or rejected invocation.",
    xmlMarkupFailure:
        "No complete XML call was recognized. Check the root name, parameter names, nesting and closing tags. Use only a currently authorized call; do not repeat an expired or rejected invocation.",
    noToolsAway: `[ERROR] No tool call was received. Use a work tool now, not plain text or a request for a user response. Continue from the established facts and prior authorizations. Do not redo completed work. Use \`attempt_completion\` only for a fully verified result.

@TOOL_REMINDER@`,
    noToolsUsed: `[ERROR] No complete tool call was received. Continue with an available action for the latest request. This reminder grants no new authorization.

@TOOL_REMINDER@

# Next Steps

If the previous response was intended as a non-blocking user-visible message and execution should continue, resend it with \`working_respond\`, or with \`phase_report\` when it reports a completed phase, then follow it with an actual work tool in the same turn.
If the user asked a question or requested clarification and your response should hand control back to the user, answer with the TURN-END \`qna_respond\` tool.
If the entire user task is complete after comparing the result with the latest request and Objective, use \`attempt_completion\`. A completed phase checklist alone is not enough.
If progress requires information or a decision only the user can provide, use \`ask_followup_question\`.
Otherwise, continue with the next non-turn-ending work step. Do not use a progress summary, intermediate milestone, automatic compaction, or context pressure as a reason to finish.
(This is an automated message. Follow the applicable tool path above rather than replying in plain text.)`,
    processAnywayContext:
        "You seem to be having trouble proceeding. The user chose to let you continue; follow any guidance they sent with this message.",
    missingToolParameterError:
        "Missing value for required parameter '@PARAM_NAME@'. Please retry with complete response.\n\n@TOOL_REMINDER@",
    toolAlreadyUsed:
        "Tool [@TOOL_NAME@] was not executed because a tool has already been used in this message. Only one tool may be used per message. You must assess the first tool's result before proceeding to use the next tool.",
    repeatedToolCall:
        "Tool [@TOOL_NAME@] has been called @COUNT@ times consecutively with identical arguments. This is not making progress. Please use a different tool or different arguments instead of repeating the same call.",
    toolUseInstructionsReminder: `# Reminder: Instructions for Tool Use
Tool uses are formatted using XML-style tags. The tool name is enclosed in opening and closing tags, and each parameter is similarly enclosed within its own set of tags. Here's the structure:
<tool_name>
<parameter1_name>value1</parameter1_name>
<parameter2_name>value2</parameter2_name>
...
</tool_name>
For example:
<attempt_completion>
<result>
I have completed the task...
</result>
</attempt_completion>
Always adhere to this format for all tool uses to ensure proper parsing and execution.`,

    // AttemptCompletionHandler
    doubleCheckVerification:
        "Before completing, compare the current result with the original task and the latest user instructions again. Consider:\n" +
        "1. Whether the user-visible outcome and expected deliverables are complete\n" +
        "2. Whether the completed checklist covered the full Objective or only one phase\n" +
        "3. Whether any work discovered during execution still needs attention\n" +
        "4. Whether the relevant verification supports the claims you plan to make\n" +
        "5. Whether known failures, skipped checks, blockers, limitations, or remaining risks are stated honestly\n" +
        "6. Whether the final result will be easy to scan without forcing a fixed heading template" +
        "@TASK_SECTION@" +
        "\n\nIf work still remains, continue the task and create the next checklist when the current phase is complete. If the entire task is complete, call attempt_completion again with a clear, readable result that does not hide known problems or unverified claims.",

    attemptCompletionNotificationSubtitle: "Task Completed",

    // AskFollowupQuestionToolHandler
    yoloAutoRespond: '[YOLO MODE] Auto-responding to question: "@QUESTION@"',
    yoloToolResult:
        '[YOLO MODE: User input is not available in non-interactive mode. You must use available tools (read_file, list_files, search_files, etc.) to gather the information you need instead of asking the user. Proceed with using tools to find the answer to your question: "@QUESTION@"]',
    invalidFollowup:
        "Question not sent. Retry ask_followup_question with one non-blank question and options as a JSON array of 2–5 non-blank strings the user can send as replies.",
    askFollowupNotificationSubtitle: "Dline has a question...",

    // MakePlanHandler
    planNeedsMoreExploration:
        "[You have indicated that you need more exploration. Proceed with calling tools to continue the planning process.]",
    planYoloAutoExecute: "[Go ahead and execute.]",
    planYoloSwitchToAct: "[The user has switched to ACT MODE, so you may now proceed with the task.]",
    planYoloSwitchFailed: "YOLO MODE: Failed to switch to ACT MODE, continuing with normal plan mode",

    // GenerateExplanationToolHandler
    generateExplanationApiNotAvailable: "API configuration not available",
    generateExplanationNoChanges: "No changes found between '@FROM_REF@' and '@TO_REF@'.",
    generateExplanationCancelled: "Explanation generation was cancelled.",

    // SubagentToolHandler
    subagentsDisabled: "Subagents are disabled. Enable them in Settings > Features to use this tool.",
    subagentImageProfileRequired: "Subagents configured with generate_image require an explicit API Profile.",
    subagentProfileUnavailable:
        "API Profile '@PROFILE@' is unavailable or not enabled for subagents. Choose an enabled subagent Profile. The parent Profile was not used.",

    // WebFetchToolHandler
    webToolsDisabled: "Dline web tools are currently disabled.",
    webFetchNotRoutedLocally:
        "Dline local web_fetch is not available for this request. Web Fetch is provider-hosted or unavailable under the current Web Tools mode.",

    // WebSearchToolHandler
    webSearchDisabled: "Dline web tools are currently disabled.",
    webSearchDomainConflict: "Cannot specify both allowed_domains and blocked_domains",

    // MakePlanHandler (non-yolo mode switch)
    planSwitchToAct: "[The user has switched to ACT MODE, so you may now proceed with the task.]",
    planSwitchToActWithMessage:
        "[The user has switched to ACT MODE, so you may now proceed with the task.]\n\nThe user also provided the following message when switching to ACT MODE:\n<user_message>\n@TEXT@\n</user_message>",

    // ApplyPatchHandler
    patchDenied: "The user denied this patch operation.",
    patchSuccess: "Successfully applied patch to the following files:",
    patchInvalidSentinels: "Invalid patch text - incomplete sentinels. Try breaking it into smaller patches.",

    // SpawnTaskHandler
    spawnTaskFailed: "Unable to start the independent task.",
    spawnTaskInvalidMode: "Invalid mode for spawn_task. Expected 'plan' or 'act'.",
    spawnTaskAborted: "Task was aborted before spawn could complete.",
    spawnTaskStarted: `Spawned new @MODE@ task "@TASK@" with ID: @CHILD_ID@. The task has been created in a new editor tab.`,

    // SearchFilesToolHandler
    searchNoResults: "Found 0 results.",
    searchAgentRestricted:
        "Search refused: '@PATH@' is restricted by '.agentignore'. This is a permission set by the workspace, not a performance exclusion, so it is not lifted by naming the path directly. Do not attempt to read or search it through the terminal or any other tool.",

    // NewTaskHandler
    newTaskCreated: "The user has created a new task with the provided context.",
    newTaskDeclinedFeedback: `${REVISION_HEADER}

${FEEDBACK_HEADING}

@FEEDBACK@

## Rules

- This request authorizes one revision of that proposal only.
- If the user has moved on, follow the latest request instead. Otherwise, apply the feedback and reply now.

## Parameters

- \`task\` (required): State the revised work as a direct instruction.
- \`context\` (required): Update the handoff with the requested corrections and retain the details needed to continue.

new_task ${EXPLICIT_USAGE}
<new_task>
<task>State the revised task.</task>
<context>Supply the revised context needed to continue.</context>
</new_task>

## Example

<new_task>
<task>Finish the settings migration and verify compatibility.</task>
<context>The migration is implemented. Run the remaining checks for both existing and new workspaces before reporting completion.</context>
</new_task>
</explicit_instructions>`,

    // ReportBugHandler
    reportBugOpened: "The editable GitHub issue form was opened for the user to review and submit.",
    reportBugOpenedWithAttachmentNotice:
        "The editable GitHub issue form was opened. Attachments were not uploaded by Dline; the user must add them in the GitHub form before submitting.",
    reportBugCancelled: "The user cancelled the bug report preview. No GitHub issue or support authorization was opened.",

    filesystemInvalid: "Invalid or missing filesystem_operation parameter: @PARAM@. Check the operation's permitted arguments.",
    filesystemResult: "Filesystem operation result: @RESULT@",
    previewResult: "preview result: @RESULT@",
    previewError:
        "preview request did not return a result [@CODE@]. If a save was interrupted, do not assume it was published or discarded.",
    filesystemNotApproved: "The filesystem operation has no verified approval for its paths. Nothing was changed.",
    filesystemActionChanged:
        "[filesystem_action_changed] Resolving path aliases changed the approved action between a move and a rename. Nothing was changed. Verify the source and destination before submitting a new call.",

    // ApprovedToolBoundary
    toolScopeWidened:
        "[scope_widened] Tool execution was refused because the canonical target escapes the scope approved for this call. Retry with the canonical external path so the correct approval can be requested.",
    toolCanonicalizationFailed:
        "[canonicalization_failed] Tool execution was refused because the target's canonical path could not be verified after approval.",

    // ProductionToolAdapter: a tool whose effect follows its result, such as new_task's handoff
    postCommitRefused: "The task was stopped before this tool call could take effect, so it did not happen.",

    // SubagentToolHandler
    subagentExecutionFailed: "Subagent execution failed",
    subagentRetryablePaused:
        "Subagent '@SUBAGENT@' stopped without producing a result (@REASON@). The activity and its accumulated context are preserved. Tell the user they can restart it with the Retry control on the subagent activity, then continue with the remaining work. Do not treat this as a completed result and do not silently re-run the same subagent. Job: @JOB_ID@",
    subagentBatchRetryablePaused:
        "@COUNT@ of @TOTAL@ subagents stopped without producing a result and are preserved for retry. Tell the user they can restart each one with the Retry control on its activity. Do not treat these as completed results.",

    // WriteToFileToolHandler
    writeToFileRetrying: "Retrying...",
    writeToFileApproachChange: "This has happened multiple times — Dline will try a different approach.",
    writeToFileNotUpdated: "The file was not updated, and maintains its original contents.",
    writeToFileNotCreated: "The file was not created.",

    // UseMcpToolHandler / AccessMcpResourceHandler
    mcpServerNotConnected: "MCP server '@SERVER_NAME@' is not connected. Check the server in MCP settings, then retry.",
    mcpServerAuthorizationFailed:
        "MCP server '@SERVER_NAME@' authorization failed. Re-authenticate the server in MCP settings, then retry.",
}

export default prompts

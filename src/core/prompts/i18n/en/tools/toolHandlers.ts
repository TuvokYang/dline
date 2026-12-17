// English tool handler error/prompt messages — key-value pairs only, no code logic.

const prompts: Record<string, string> = {
    toolDenied: "The user denied this operation.",
    generationLoopWarning:
        "The previous reply repeated @CHANNEL@ without adding new information, so it was stopped. Do not continue that repetition. Resume the original task from its current facts and take the next concrete step.",
    generationLoopChannelText: "the same text",
    generationLoopChannelReasoning: "the same reasoning",
    awayActive:
        "Away Mode is active. The user is unavailable. Make routine decisions within the task scope and call the next work tool; do not wait for confirmation or repeat a status-only reply. Run necessary commands that stay within the workspace without asking for another approval. Do not read, write, or modify unrelated files outside the workspace, including through commands. Necessary access outside the workspace still requires explicit authorization; using a workspace working directory does not change that. Respect existing task constraints and tool restrictions. If approval is missing, leave that operation blocked and continue any independent work. Complete only when the requested outcome is verified.",
    awaySubagents:
        "Available subagents may help with independent research or review within their advertised capabilities and the task scope.",
    awayExited:
        "Away Mode has ended. Disregard the earlier Away Mode directions to proceed without user input. Follow the normal task rules and interaction requirements again, including asking the user when those rules require a decision.",
    awayFeedback:
        "The user is away and is not available to answer. While Away Mode is active, choose your recommended in-scope approach and call the next work tool now. For routine decisions and necessary workspace-local commands, do not wait for another confirmation. This is not approval for operations that still require it.",
    awayAskTimeout: "The user has not responded.",
    awayCommandTimeout:
        "No approval response was received before the deadline. This command was not approved and must not run. For operations inside the workspace that the user has already authorized, do not request approval again. This does not authorize new or unapproved operations.",
    interruptedCommand:
        "This command was interrupted while waiting for a decision and was not executed. Reassess the current task before proposing further work.",
    interactionFeedbackRecorded: "The user response was received. Its content follows this tool result.",
    toolError: "The tool execution failed with the following error:\n<error>\n@ERROR@\n</error>",
    noToolsUsed: `[ERROR] You did not use a tool in your previous response! Please retry with a tool use.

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
    spawnTaskFailed:
        "Spawn task failed: unable to access extension context from parent task. The parent task must have an active controller context.",

    // SearchFilesToolHandler
    searchNoResults: "Found 0 results.",
    searchAgentRestricted:
        "Search refused: '@PATH@' is restricted by '.agentignore'. This is a permission set by the workspace, not a performance exclusion, so it is not lifted by naming the path directly. Do not attempt to read or search it through the terminal or any other tool.",

    // NewTaskHandler
    newTaskCreated: "The user has created a new task with the provided context.",
    newTaskDeclinedFeedback: "The user provided feedback instead of creating a new task:\n<feedback>\n@FEEDBACK@\n</feedback>",

    // ReportBugHandler
    reportBugOpened: "The editable GitHub issue form was opened for the user to review and submit.",
    reportBugOpenedWithAttachmentNotice:
        "The editable GitHub issue form was opened. Attachments were not uploaded by Dline; the user must add them in the GitHub form before submitting.",
    reportBugCancelled: "The user cancelled the bug report preview. No GitHub issue or support authorization was opened.",

    filesystemInvalid: "Invalid or missing filesystem_operation parameter: @PARAM@. Check the operation's permitted arguments.",
    filesystemResult: "Filesystem operation result: @RESULT@",
    previewResult: "UI preview result: @RESULT@",
    previewError:
        "UI preview request did not return a result [@CODE@]. If a save was interrupted, do not assume it was published or discarded.",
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

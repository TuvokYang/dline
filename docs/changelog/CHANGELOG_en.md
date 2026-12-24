# Changelog

## [Unreleased]

### Added
- Choose a workspace folder or Git worktree in the composer for the current task, retain the selection with the task, and run commands there by default without changing other tasks’ working directories.
- Pause or resume delivery of individual queued messages and keep paused messages on hold when you reopen the task.
- Refresh model suggestions and select a model or enter a custom ID for Plan or Act in the composer, retaining the choice when reopening the task without changing the Profile or other tasks.
- With notifications enabled, handle short approvals and questions from system alerts on supported Windows, macOS, and Linux desktops, with controls that vary by platform.
- Click the notification body to return to the original task and message, or use View task in the lower right of VS Code after an explicit native delivery failure.
- Enable voice input and select a Profile that supports transcription to dictate a draft, edit it, and send it manually.
- View images, play videos, and interact with HTML prototypes in chat cards, then use the top-right arrow to reopen a saved version in VS Code.
- Save the selected preview file to disk from the editor using a system dialog that starts in the current workspace.
- Play approved MP4 and WebM files up to 1 GB directly from the workspace without copying the video.
- The file tool can create, copy, move, or delete files and folders under your approval settings and requests the system trash for deletions without falling back to permanent removal.
- File operation cards show a model-reported risk warning on the right without letting that flag alone block enabled workspace auto-approval.
- Main tasks using models with PDF input can read PDFs fetched from the web directly within the file size and page limits.
- Plan, report, and completion cards show each stage’s start and end times, usage, cache hit rate, tool calls, and main-task generation speed when timing data is available.
- Azure OpenAI is now a separate provider with resource API key or Microsoft Entra ID authentication and migration of existing Azure resource Profiles from OpenAI.
- The built-in OpenAI chat model list includes GPT-6.3 Astra without a remote refresh.
- Profiles can select persistent reasoning for supported models, with Codex options based on the current account’s model capabilities.
- Moonshot Profiles can choose the China or International API line and switch between the Chat Completions, Responses, and Anthropic Messages protocols.
- The Moonshot model list now covers the K3 series, refreshes from the remote listing, and keeps declared capabilities for models the listing leaves undescribed.

### Changed
- Multi-root workspaces save each task’s selected workspace root, and the worktree view lists and manages only that root’s worktrees.
- Sending messages, steering a running task, and switching Profiles take less time when several tasks share a workspace.
- Reopening a long conversation makes earlier messages and task controls available sooner.
- The checkpoint initialization notice now appears after 30 seconds instead of 15, with its text in the current interface language.
- With reuse enabled, VS Code opens one terminal on demand named `Dline` followed by the task ID, reuses it only within that task, and lets you cancel commands waiting for it.
- With reuse enabled, Background Exec keeps three processes on standby and replaces each after a single command.
- Automated commands stay out of manual session history in supported shells.
- Windows PowerShell pre-command failures now report the entry index and exit code or error category in the log.
- Long commands show the expand arrow beside the text, and long output uses a semicircular button at the bottom center of the pane to reduce empty space.
- The queue count, steering indicator, and arrow are vertically centered between the toolbar and the input box.
- Queued images appear as thumbnails you can hover over to enlarge or click to open.
- With VS Code shell integration active, Bash and Windows PowerShell cards show each command’s output and exit code without printing exit-code delimiters in the terminal.
- Independent tool calls can run in parallel subject to approvals and a concurrency limit you can adjust in Settings.
- Context Manager groups compaction, checklist, and environment settings and defaults to sending only environment changes until a full refresh after compaction.
- Each workspace saves its own default Profile selected on the start screen.
- Experimental features have a separate settings page visible only when both usage and error reporting are enabled.
- About explains how usage reports support future public statistics and rankings and how error and warning reports help improve stability.
- Model lists support manual refresh and reuse cached results after restart, refreshing automatically on open only when missing or expired.
- OpenAI defaults to GPT-6.2 Sol and uses `xhigh` on supported models when thinking is enabled without a selected effort.
- The DeepSeek model list can show capabilities reported by the provider.
- Chat and Settings share usage refresh per Profile in each workspace, normally every 60–72 seconds for Antigravity, DeepSeek, OpenCode Go plans and Codex, and only on demand for Claude Code.
- The chat toolbar shows only the usage reading and stays blank if the first lookup fails; hover over or click the usage area to see errors.
- Capability Configuration groups Web Tools and each Profile’s image generation switch and image source, and hides those controls while global image generation is off.
- MCP settings control workspace server defaults, and opening a window or restoring a task skips automatic startup when MCP or the server is disabled by default.
- Disabling an MCP server for a workspace or task leaves established shared connections available to other tasks.
- The MCP quick menu and settings show connecting servers immediately without making other servers wait for slow connections.
- MCP results automatically detect embedded images and Markdown and let you switch views or copy the original text per result.
- Running MCP calls show elapsed time and timeout limits and stay collapsed across panel switches and incoming results if you folded them.
- Subagent MCP tool selection groups tools by server.
- Only subagents without an explicit Profile inherit the main task’s Act settings; an unavailable explicit Profile stops that subagent with an error.
- Chat and Activities share command and subagent status and controls, and summaries count calls and failures by file operation and list checklist changes separately.
- In narrow sidebars, Activities gives the command environment name and execution mode their own line.
- In short message areas, trajectory previews leave room for the expand and scroll buttons.
- Environment settings refresh on file changes and recheck external updates received during a save without replacing newer drafts.
- File operations expand while running and collapse on completion by default, with line numbers and change markers in expanded edits.
- Narrow sidebars prioritize input, output, and cache hit rate, keep the toolbar on one line, and fit menus to the composer.
- The context bar renames “Durable” to “Cache prefix” and shows percentages in the details and compaction dialog.
- Follow-up questions offer 2–5 choices, accept typed answers, and include all choices when copied.
- Checklists show total and per-item work time, pause timing while waiting for a reply, and retain start and end times after archival and reopening.
- Focus Chain can remind the model to review progress by round or active time and check for delays on long-running items without pausing the task.
- Dline-specific changes use Apache 2.0-NC with its No Claude exclusion, while the original Cline code retains its Apache 2.0 license.
- Moonshot settings now use model selection, capability configuration, and a thinking level (low, high, or max) instead of a fixed API version option.
- Capability Configuration now appears inside the model configuration area for every provider instead of being appended at the end of the form.

### Fixed
- Fixed the missing Retry action when API authentication is rejected (401); these failures still skip automatic retry, and you can manually retry in the same task after fixing or switching the Profile.
- Output card borders and scroll positions no longer jump repeatedly as consecutive commands finish.
- Chat follows streaming replies and compaction summaries and holds your place when you scroll up.
- Image thumbnails appear again in the input queue and task header.
- Reopened tasks can use Explain Changes on a completion card even without a running session.
- Reopening a task now loads earlier messages when the last page alone leaves too little content to scroll.
- Checkpoints no longer miss edits that preserve file size and modification time when file notifications are unavailable.
- Opening a task no longer initializes checkpoints or shows past errors, and current initialization failures show the full message with a working retry action.
- Number input arrows in Settings now follow the editor theme without a white patch in dark mode.
- Saving a Profile no longer lets an older settings response overwrite newer edits.
- Refreshing the remote MCP server list no longer overwrites unsaved edits.
- OpenAI image-only models no longer appear in the chat model list and can be selected separately under the image source.
- Responses streams record usage across terminal event types.
- Quota reset times use the local time zone.
- Antigravity usage queries now retry after temporary failures and show the error alongside the last reading and its timestamp.
- Moonshot models now declare native tool calling and pass the selected thinking effort to the request.
- Chat cards now scroll inside the card with a fixed header, capped at 60vh by default and 200vh for report, plan, and completion cards.
- Fixed a late write during task close re-claiming the database and preventing the task from resuming afterwards.
- Fixed the Profile image generation switch being tied to the global Features switch; it now controls image generation for that Profile only, and Profile image generation controls stay hidden while the global switch is off.

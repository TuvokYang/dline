# Changelog

## [0.16.0]

### Added
- Choose a workspace folder or Git worktree in the composer for the current task without changing other tasks’ working directories.
- Pause or resume delivery of individual queued messages and keep paused messages on hold when you reopen the task.
- With notifications enabled, approve or reject local and remote task requests or select a follow-up answer and add a note in the current Dline view.
- When VS Code is in the background, Dline tries local desktop notifications first, and Windows users can return to the originating task and message from the notification.
- Enable voice input and select a Profile that supports transcription to dictate a draft, edit it, and send it manually.
- View revisions of PNGs, SVGs, and HTML prototypes in VS Code and see images and videos directly in chat cards.
- Play approved MP4 and WebM files up to 1 GB directly from the workspace without copying the video.
- The file tool can create, copy, move, or delete files and folders under your approval settings and requests the system trash for deletions without falling back to permanent removal.
- Main tasks using models with PDF input can read PDFs fetched from the web directly within the file size and page limits.
- Plan, report, and completion cards show each stage’s start and end times, usage, cache hit rate, tool calls, and main-task generation speed when timing data is available.
- Azure OpenAI is now a separate provider with resource API key or Microsoft Entra ID authentication and migration of existing Azure resource Profiles from OpenAI.
- The built-in OpenAI chat model list includes GPT-6.3 Astra without a remote refresh.
- Profiles can select persistent reasoning for supported models, with Codex options based on the current account’s model capabilities.

### Changed
- Sending messages, steering a running task, and switching Profiles take less time when several tasks share a workspace.
- History and task controls are available sooner when you reopen a long conversation.
- With reuse enabled, VS Code opens one terminal on demand named `Dline` followed by the task ID and starts a fresh one for a different task to keep environments and output separate.
- When the VS Code terminal is busy, you can cancel queued commands before they run.
- With reuse enabled, Background Exec keeps three processes on standby and replaces each after a single command.
- Automated commands stay out of manual session history in supported shells.
- With VS Code shell integration active, Bash and Windows PowerShell cards show each command’s output and exit code without printing exit-code delimiters in the terminal.
- Independent tool calls can run in parallel subject to approvals and a concurrency limit you can adjust in Settings.
- Context Manager groups compaction, checklist, and environment settings and defaults to sending only environment changes until a full refresh after compaction.
- Each workspace saves its own default Profile selected on the start screen.
- Model lists support manual refresh and reuse cached results after restart, refreshing automatically on open only when missing or expired.
- OpenAI defaults to GPT-6.2 Sol and uses `xhigh` on supported models when thinking is enabled without a selected effort.
- The DeepSeek model list can show capabilities reported by the provider.
- Capability Configuration groups Web Tools and image sources and retains each Profile’s bindings when image generation is off.
- MCP settings control workspace server defaults, and opening a window or restoring a task skips automatic startup when MCP or the server is disabled by default.
- Disabling an MCP server for a workspace or task leaves established shared connections available to other tasks.
- The MCP quick menu and settings show connecting servers immediately without making other servers wait for slow connections.
- MCP results automatically detect embedded images and Markdown and let you switch views or copy the original text per result.
- Running MCP calls show elapsed time and timeout limits and stay collapsed across panel switches and incoming results if you folded them.
- Subagent MCP tool selection groups tools by server.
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

### Fixed
- Output card borders and scroll positions no longer jump repeatedly as consecutive commands finish.
- Chat follows streaming replies and compaction summaries and holds your place when you scroll up.
- Image thumbnails appear again in the input queue and task header.
- Reopened tasks can use Explain Changes on a completion card even without a running session.
- Checkpoints no longer miss edits that preserve file size and modification time when file notifications are unavailable.
- Saving a Profile no longer lets an older settings response overwrite newer edits.
- Refreshing the remote MCP server list no longer overwrites unsaved edits.
- OpenAI image-only models no longer appear in the chat model list and can be selected separately under the image source.
- Responses streams record usage across terminal event types.
- Quota reset times use the local time zone.

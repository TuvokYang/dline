# Changelog

## [Unreleased]

### Added
- The built-in OpenAI model picker includes GPT-6.3 Astra without relying on remote model discovery.
- Azure OpenAI is a separate provider with resource API key or Microsoft Entra ID authentication and migration of existing Azure resource Profiles from OpenAI.
- Voice input transcribes recordings into the draft, retains quiet passages that stand out from the background, and clears errors after 10 seconds.
- `preview` saves and displays versions of PNGs, SVGs, videos, and HTML prototypes in VS Code.
- Markdown in chat cards supports embedded PNGs, SVGs, and videos.
- `filesystem_operation` creates, copies, moves, or deletes files and directories under the configured approval policy.
- Explicit deletes request the system trash without falling back to permanent deletion.
- File operations expand while running and collapse on completion by default, with file links and deleted item types in results.
- Activity summaries count calls and failures by file operation and list checklist changes separately.
- Local and remote tasks support approving, rejecting, or selecting a reply with an optional note in the current Dline view, with local desktop notifications attempted first in the background.
- Finalized plan, report, and completion cards show each stage's timing, usage, cache hit rate, and tool calls, with TPS based on measured main-task generation time.
- Checklists retain start and end times after archival and reopening.
- Profiles can select persistent reasoning for supported models, with Codex options based on the selected account's model capabilities.

### Changed
- Provider model pickers have a refresh button and refresh automatically on open only when the list is missing or expired.
- OpenAI custom headers are collapsed by default.
- Provider forms use consistent spacing between fields and groups, and Model Configuration is now Capability Configuration.
- The Web Tools dropdown translates `Auto` in the Simplified Chinese interface.
- OpenAI defaults to GPT-6.2 Sol and uses `xhigh` for models that support it when thinking is enabled and no effort is selected.
- Capability Configuration groups Web Tools and image sources; the global image switch stays steady on save and keeps Profile bindings when off.
- The MCP quick menu matches the composer width, and status messages match their indicators in both the menu and settings.
- MCP settings now control workspace server defaults, and turning off a server for a workspace or task leaves established shared connections open.
- Opening a window or restoring a task skips automatic startup when MCP is off or a project server is disabled by default in the workspace.
- MCP settings and the quick menu list connecting servers immediately, so slow connections no longer delay other servers from appearing or starting.
- Subagent MCP capability selection groups tools by server.
- Provider model lists can reuse the local cache after a restart.
- DeepSeek model discovery reads model capabilities supplied by the server.
- Each workspace saves its own default Profile selected on the start screen.
- Chat, Settings, MCP management, and History use a centered column up to 768 pixels wide, with a 250-pixel minimum for Chat.
- Narrow views prioritize input, output, and cache hit rate, keep the toolbar on one line, and fit menus to the composer.
- The context bar renames “Durable” to “Cache prefix” and moves percentages to the details and compaction dialog.
- User messages sit on the right and folded summaries on the left, with distinct icons for Q&A, reports, and replies.
- Chat follows streaming replies and compaction summaries smoothly and holds your place when you scroll up.
- Expanded file edits show line numbers and change markers, and available file paths in replies open directly.
- Chat and Activities share status indicators and controls for commands, subagents, and capability calls.
- MCP calls you collapse while running stay collapsed across panel switches and when results arrive.
- Current and past checklists share a scrollbar and highlight each group on hover.
- The Standard prompt groups to-dos by verifiable outcome and calls for updates when scope or order changes.
- Follow-up questions offer 2–5 options, accept typed answers, and include the options when copied.

### Fixed
- OpenAI image-only models no longer appear in the conversation model picker and are selected separately under the image source.
- Saving a Profile no longer lets an older settings snapshot overwrite newer field edits.
- Refreshing the remote MCP server list no longer overwrites unsaved form edits.
- Reopened tasks can explain changes without a running session.
- The chat keeps the latest streamed text visible when following a growing reply at the bottom.
- Responses streams record usage across terminal event types.
- Quota reset times use the local time zone.

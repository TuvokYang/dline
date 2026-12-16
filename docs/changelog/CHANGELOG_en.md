# Changelog

## [Unreleased]

### Added
- The built-in OpenAI model picker includes GPT-6.3 Astra without relying on remote model discovery.
- Azure OpenAI is a separate provider with resource API key or Microsoft Entra ID authentication and migration of existing Azure resource Profiles from OpenAI.
- Voice input transcribes recordings into the draft, retains quiet passages that stand out from the background, and clears errors after 10 seconds.
- Tasks in VS Code can save and inspect UI prototype revisions and preview HTML in the editor.
- The new `filesystem_operation` tool creates, copies, moves, or deletes files and directories under the configured approval policy.
- File operation results collapse by default and distinguish deleted files, directories, and links, with activity summaries counting calls and failures by operation.
- Profiles can select persistent reasoning for supported models, with Codex options based on the selected account's model capabilities.

### Changed
- Provider model pickers have a refresh button and refresh automatically on open only when the list is missing or expired.
- OpenAI custom headers are collapsed by default.
- Provider forms use consistent spacing between fields and groups, and Model Configuration is now Capability Configuration.
- The Web Tools dropdown translates `Auto` in the Simplified Chinese interface.
- OpenAI defaults to GPT-6.2 Sol and uses `xhigh` for models that support it when thinking is enabled and no effort is selected.
- Capability Configuration groups Web Tools, the global image generation switch, and the Profile's image source, retaining bindings when generation is off.
- The MCP quick menu and settings show centered messages that match the status dot color and sit between the diagnostics toggle and action buttons when diagnostics are available.
- MCP settings now control workspace server defaults, and turning off a server for a workspace or task leaves established shared connections open.
- Opening a window no longer starts MCP servers automatically when MCP is off or the workspace excludes those servers by default.
- MCP settings and the quick menu list connecting servers immediately, so slow connections no longer delay other servers from appearing or starting.
- Subagent MCP capability selection groups tools by server.
- Provider model lists can reuse the local cache after a restart.
- DeepSeek model discovery reads model capabilities supplied by the server.
- Each workspace saves its own default Profile selected on the start screen.
- Chat, Settings, MCP management, and History use a centered column up to 768 pixels wide and fill the available width in narrower windows.

### Fixed
- OpenAI image-only models no longer appear in the conversation model picker and are selected separately under the image source.
- Saving a Profile no longer lets an older settings snapshot overwrite newer field edits.
- Refreshing the remote MCP server list no longer overwrites unsaved form edits.
- Reopened tasks can explain changes without a running session.
- The chat keeps the latest streamed text visible when following a growing reply at the bottom.
- Responses streams record usage across terminal event types.
- Quota reset times use the local time zone.

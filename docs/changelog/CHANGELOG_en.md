# Changelog

## [Unreleased]

### Added
- The built-in OpenAI model picker includes GPT-6.3 Astra without relying on remote model discovery.
- Azure OpenAI is a separate provider with resource API key or Microsoft Entra ID authentication and migration of existing Azure resource Profiles from OpenAI.
- The Antigravity provider uses your local `agy` sign-in and runs tools through Dline in standard mode, with optional tool delegation to `agy` for subagents under Dline’s approval settings.
- Antigravity Profiles offer model-specific reasoning effort, five-hour and weekly quotas, and cost estimates based on custom prices.
- Main tasks and standard subagents stop a repeating reply or reasoning stream and automatically continue the task.
- General settings add a stream idle timeout in seconds (120 by default); when a model response produces nothing within that window, Dline stops the request and sends it again.
- The composer adds voice input that transcribes recordings into the draft.

### Changed
- Provider model pickers have a refresh button and refresh automatically on open only when the list is missing or expired.
- OpenAI custom headers are collapsed by default.
- Provider forms use consistent spacing between fields and groups, and Model Configuration is now Capability Configuration.
- The Web Tools dropdown translates `Auto` in the Simplified Chinese interface.
- OpenAI defaults to GPT-6.2 Sol and uses `xhigh` for models that support it when thinking is enabled and no effort is selected.
- Panels in the same workspace share quota readings for the active Profile, including the recent tasks view and narrow sidebars.
- Compaction summaries show scrollable Markdown in a collapsible view with task progress listed separately.
- When a follow-up arrives during a task, Dline prompts the model to answer it and continue unfinished steps.
- Long tasks reuse cached rules and serialized state, and hidden panels batch streaming updates.
- Terminals keep three warm spares by default, so concurrent commands pick up an idle terminal sooner.
- The OpenAI provider no longer offers its own Responses stream idle timeout; the general stream idle timeout applies.
- The quota bar and settings usage summary prioritize exhausted blocking windows, then select the first non-100% window in 5-hour, daily, weekly, and monthly order.
- Workspaces persist ACP child process PIDs and clean them up only after 24 hours of continuous idle time instead of disposing them after short idle gaps.
- The About settings reporting section clarifies how usage and error reporting support performance metrics, bug fixes, and experimental features.

### Fixed
- OpenAI image-only models no longer appear in the conversation model picker and remain selectable in image settings.
- The quota bar clears previous readings when switching models, Profiles, or modes.
- Task and subagent metrics hide zero-cost amounts.
- Switching from Plan to Act with an empty input continues a task awaiting feedback on a plan, question, or report.
- Switching modes from history applies to the selected task and respects locks held by other windows.
- Tasks continue after a successful manual `/compact`.
- Manually restoring a checkpoint pauses the task until you select Resume to send the next request.
- Tasks that change workspace files show View Changes and Explain Changes as soon as they finish.
- Profile tooltips show the effective model ID, context window, and prices.
- Local absolute paths, `file://` URIs, and `#L` line-fragment links in Markdown open in VS Code at the target line.
- Subagent views show the timeout used for that run.
- Healthy telemetry endpoints continue receiving live data when a local endpoint or organization log replay fails.
- OpenCode Go 5-hour quotas participate properly in quota bar and settings summary selection.
- OpenAI Codex (ChatGPT Subscription) recovers cleanly from expired refresh tokens, keeps main usage visible when reset-credits requests fail, and displays `Plus`, `Pro 100`, `Pro 200`, and `Pro 500` plan tiers accurately.
- Released ACP child processes are no longer recorded as busy, so idle cleanup starts at the actual release time.

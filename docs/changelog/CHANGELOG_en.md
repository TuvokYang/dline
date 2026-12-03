# Changelog

## [0.14.5]

### Added
- The Antigravity provider uses your local `agy` sign-in and runs tools through Dline in standard mode, with optional tool delegation to `agy` for subagents under Dline’s approval settings.
- Antigravity Profiles offer model-specific reasoning effort, five-hour and weekly quotas, and cost estimates based on custom prices.
- Main tasks and standard subagents stop a repeating reply or reasoning stream and automatically continue the task.

### Changed
- Panels in the same workspace share quota readings for the active Profile, including the recent tasks view and narrow sidebars.
- Compaction summaries show scrollable Markdown in a collapsible view with task progress listed separately.
- When a follow-up arrives during a task, Dline prompts the model to answer it and continue unfinished steps.
- Long tasks reuse cached rules and serialized state, and hidden panels batch streaming updates.
- Terminals keep three warm spares by default, so concurrent commands pick up an idle terminal sooner.

### Fixed
- The quota bar clears previous readings when switching models, Profiles, or modes.
- Task and subagent metrics hide zero-cost amounts.
- Switching from Plan to Act with an empty input continues a task awaiting feedback on a plan, question, or report.
- Switching modes from history applies to the selected task and respects locks held by other windows.
- Tasks continue after a successful manual `/compact`.
- Manually restoring a checkpoint pauses the task until you select Resume to send the next request.
- Tasks that change workspace files show View Changes and Explain Changes as soon as they finish.
- Profile tooltips show the effective model ID, context window, and prices.
- Absolute local file links in Markdown open in VS Code at the specified line.
- Subagent views show the timeout used for that run.
- Healthy telemetry endpoints continue receiving live data when a local endpoint or organization log replay fails.

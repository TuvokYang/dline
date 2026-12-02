# Changelog

## [Unreleased]

### Added
- Added the Antigravity (ACP) provider over the local `agy` CLI with local sign-in, standard and approval-gated subagent modes, account quota display, and custom pricing.
- Stopped replies or reasoning stuck in repetitive loops immediately, showing a transient error card and resuming the task automatically.

### Changed
- Consolidated account usage polling into one workspace-level service and enabled the bottom UsageBar in RECENT and narrow sidebars.
- Collapsed compaction summaries into a scrollable Markdown view while displaying `task_progress` separately.
- Improved rule caching, state broadcast serialization, hidden-panel stream buffering, and telemetry channel isolation to reduce overhead on long tasks.

### Fixed
- Fixed the bottom UsageBar briefly flashing stale usage from the previous Profile when switching models, Profiles, or modes.
- Fixed task and subagent metrics displaying `0.000` when the billed cost is zero.
- Fixed switching from Plan to Act with an empty input failing to continue an awaiting plan dialog.
- Fixed View Changes and Explain Changes buttons not appearing immediately after a task completes with workspace changes.
- Fixed model Profile hover cards not showing the real model ID, context window, and pricing.
- Fixed follow-up messages interrupting unfinished steps and restored checkpoints sending requests automatically instead of pausing.
- Fixed local absolute path links in Markdown (including drive letters and `:line`) not opening in VS Code, and subagent views showing inaccurate timeouts.
- Fixed unavailable local telemetry endpoints or organization log replay failures disrupting active telemetry uploads.

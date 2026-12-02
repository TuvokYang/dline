# Changelog

## [Unreleased]

### Added
- A reply or reasoning step that repeats without new information now stops immediately and the original task resumes on its own.
- Added the Antigravity provider over the local `agy` CLI (ACP), reusing local sign-in.
- Added standard and subagent-only delegated modes for Antigravity, with delegated permissions governed by Dline approval rules.

### Changed
- Reading a task title now takes only the first line instead of traversing the entire message history.
- State broadcasts now deep-serialize the same complete snapshot only once.
- Rules and external instruction sources now reuse what was already read, re-reading only after an explicit refresh or a source change.
- Reading context usage no longer builds an intermediate array.
- Streaming frames buffered while the panel is hidden now have line and character limits and commit at the limit instead of being dropped.
- Logs, Metrics, and Traces now send independently, so one slow or failing channel no longer affects the others.

### Fixed
- Model Profile hover cards now show the real model ID, Provider, context window, and pricing, wrapping long IDs automatically.
- An unavailable local telemetry endpoint no longer shuts down remote signals that are still healthy.
- A failed organization log replay no longer interrupts a live upload that is still working.
- After an organization log file is replaced with same-length content, replay no longer skips the new content permanently.
- A cancelled organization log replay no longer writes a cursor that has already expired.
- A message sent while work is in progress no longer replaces the current task; unfinished work continues in order, and the task turns only on an explicit request.
- Restoring from a checkpoint now leaves the task paused with input and Resume available and no automatic request, and the task can still be resumed after reopening.
- A compaction summary now collapses to a scrollable multi-line window matching the thinking row, renders as Markdown in both collapsed and expanded views, and shows task_progress separately.
- A local absolute path link in Markdown, including a drive letter and a `:line` suffix, now opens and locates the file in VS Code, with a notice when the file is missing.
- Subagent cards and Activities entries now show the timeout that actually applied to that run.
- A transient repetition error now appears in the error card, and the correction sent to the model is no longer shown to the user.
- Task completions with workspace changes now show the View Changes and Explain Changes buttons immediately, without waiting for follow-up feedback.

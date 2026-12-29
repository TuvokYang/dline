# Changelog

## [Unreleased]

### Added
- Manual `spawn_task` approvals let you choose the independent task's Profile, model, thinking level or budget, and service tier, and show those choices in history.
- The composer and Moonshot settings now show available funds, cash, vouchers, and today's usage for the current Profile on this device.
- Before a task starts, the composer can temporarily choose a Plan or Act model, thinking effort or budget, and service tier; starting the task applies those choices.
- Added the Grok Subscription (`xai-grok`) provider with profile-scoped xAI OAuth sign-in and refresh, shared Grok model and Responses/Chat Completions protocol settings, and subscription plan, weekly/monthly quota window, and positive prepaid balance tracking.

### Changed
- Terminal execution now defaults to Background Exec, preserving saved mode choices and existing foreground wait behavior.
- Terminal execution phases, routine fallbacks, and related internal diagnostics now appear only in debug logs.
- Raised the default and maximum number of concurrent tool calls from 32 to 128, preserving lower configured values and counting terminal commands separately.
- Model response language now defaults to Auto and preserves saved choices.
- The checkpoint menu now shows Restore Task Only first, with Restore Files Only and Restore Files & Task under More options.
- TODO guidance now appears in a separate text block outside environment details, without internal labels.
- Creating the first or next phase's checklist through `task_progress` now requires a title, sections with items, and at least one unchecked item across the list.
- Long-running item reminders now add a random 0–20% to the configured active time, for a default interval of 30–36 minutes.
- Each provider’s Capability Configuration now lets you set context and output limits separately and clear them to restore defaults.
- Context windows of at least 1,000,000 tokens default to 60% rounded down to the nearest 1,000 tokens, and output defaults to at most 128,000 tokens, with explicit settings taking precedence.
- Capability Configuration groups Web Tools and each Profile’s image generation switch and image source, and hides those controls while global image generation is off.
- Upgraded the xAI provider with Grok 4.7/4.6/4.5/4.3/4.20 models, `/v1/models` remote discovery, Responses API and hosted web search support, and context window, capability, banded pricing, and thinking effort controls.

### Fixed
- VS Code terminals no longer pop up or close when commands finish, keep their tabs across task switches and when reuse is off, and can be opened from command cards and Activities.
- VS Code Terminal now tracks commands through native shell integration without exit markers or automatic clipboard reads, distinguishing unstarted commands, unverified results, and incomplete output instead of repeating integration warnings.
- Fixed forced serialization of independent subagents, reads of different files, and separate background commands in the same turn.
- Fixed status and cancellation interference between concurrent commands and prevented cancelled subagents from starting after waiting in the queue.
- `execute_command` now supports `task_progress` and updates the checklist only after a confirmed successful exit with code 0.
- Only successful tool calls can update the checklist through `task_progress`; failed, denied, cancelled, or partially successful calls no longer check off items.
- Fixed PowerShell in Background Exec on Windows reporting failed commands as successful and incorrectly checking off TODO items.
- Archived checklists now show both the main title and section headings.
- External edits sync again after a directory occupying the checklist path is replaced with the checklist file.
- Changing the model response language now flags a stale prompt and sends the new preference once in environment details unless the prompt is refreshed first.
- Switching Profiles now keeps the draft in the composer instead of sending it automatically.
- Fixed higher device grant limits blocking usage reporting and remote diagnostics, and restored automatic grant renewal for existing usage queues.
- `npm run vsix:dev` now prefixes all-numeric short Git SHAs with `d` so leading zeros no longer cause version validation failures.
- Fixed Antigravity billing totals being mistaken for context usage, inflating the task header count and triggering premature compaction.
- Antigravity Standard Provider now sets the CLI auto-compaction threshold to Dline's current context window to reduce duplicate compaction.
- LM Studio now prefers the loaded context length and no longer uses it as the output limit.
- Ollama sends separate context and output limits and uses a 32,768-token window when neither the model nor the Profile specifies one.
- Settings, new task drafts, and existing tasks now show models in the same order for a given Profile, without remote requests when opening or searching the list.
- An exact match for a custom model ID now fills in missing model details while preserving the entered ID and configured overrides.
- The host refreshes models on a three-hour cache cycle; the icon spins during manual refresh, and the last successful list stays usable during refresh and after failures.
- In narrow views, the composer truncates long profile and model names and wraps controls as needed to keep usage and the mode switch accessible.
- The usage button now matches neighboring composer buttons on hover and keyboard focus.
- Hovering over an image in the task title keeps its preview inside the chat column without also showing task details.
- Recognized slash commands, skills, and `@` mentions now show their text instead of an empty highlight in the composer.
- Calls without valid explicit authorization are rejected directly instead of showing an approval card that cannot authorize the action.
- Corrected native tool mode guidance to tell the model to reply directly with complete XML for authorized explicit calls.
- Explicit slash commands now include user feedback in the instruction block, while Skills and Workflows use their own formats.
- Explicit tool calls no longer accept attributes, fields, or CDATA not declared by the template.
- Corrected the product name in the `/reportbug` command description to Dline.
- Switching the task model keeps configured model capabilities, context window, and thinking settings; overrides the selected model does not support are skipped at runtime.
- Preview cards no longer scroll as a whole: only inner content scrolls with themed scrollbars, and card heights round down to whole pixels.
- Fixed the Profile image generation switch being tied to the global Features switch; it now controls image generation for that Profile only, and Profile image generation controls stay hidden while the global switch is off.

# Changelog

## [0.16.0]

### Added
- Choose a workspace folder for the current task and keep it with the task so commands run there by default without changing other tasks.
- Pause or resume individual queued messages and keep paused messages on hold after reopening the task.
- Refresh model suggestions and pick a Plan or Act model or custom ID in the composer while keeping the choice after reopening the task.
- With notifications enabled, system notifications handle short approvals and questions on supported desktops, and Windows desktop notifications show the workspace, task title, current status, and the Dline app icon.
- Click the notification body to return to the original task and message or use View task in VS Code after a native delivery failure.
- Enable voice input with a transcription Profile to turn recordings into a draft you edit before sending.
- Chat cards show images and play videos and can operate HTML prototypes and reopen a saved version in VS Code.
- Save the current file to disk from the preview editor with a system dialog that first opens in the current workspace.
- Play approved MP4 and WebM files up to 1 GB directly from the workspace without copying the video.
- The file tool creates and manages files and folders under your approval settings and sends deletions to the system trash without falling back to permanent removal.
- File operation cards show a model-reported danger marker that does not block enabled workspace auto-approval.
- Main tasks using models with PDF input can read web-fetched PDFs directly within the file size and page limits.
- Plan and completion cards show each stage’s start and end times and usage and cache hit rate when timing data exists.
- Azure OpenAI is a separate provider with resource API key or Microsoft Entra ID sign-in and migrates existing Azure resource Profiles from OpenAI.
- The built-in OpenAI chat model list adds GPT-6.3 Astra without a remote refresh.
- Profiles can select persistent reasoning for supported models and Codex options follow the current account’s model capabilities.
- Moonshot Profiles choose the China or International API line and switch between the Chat Completions and Responses and Anthropic Messages protocols.
- The Moonshot model list covers the K3 series and refreshes from the remote listing while keeping local capability declarations when the listing omits them.
- MiniMax adds `MiniMax-M4` and `MiniMax-M4-highspeed` to the model list.
- The preview editor can edit content and save drafts and publish new versions that a chat can reference.
- Chat and Settings and MCP and history share one centered layout with refined shared button colors.
- Tool cards and Activities share status and folding with consistent command and subagent display and controls.
- File operation cards show progress and link paths to the editor.
- Markdown cards render inline PNG and SVG and video.

### Changed
- Multi-root workspaces save each task’s selected workspace root.
- Sending messages and steering a running task and switching Profiles take less time when several tasks share a workspace.
- Reopening a long conversation makes earlier messages and task controls available sooner.
- The checkpoint initialization notice appears after 30 seconds instead of 15 and follows the interface language.
- Terminal reuse stays within one task and reuses a terminal named `Dline` plus the task ID while waiting commands queue or cancel.
- With reuse enabled Background Exec keeps three standby processes and replaces each after a single command.
- Automated commands stay out of manual session history in supported shells.
- Windows PowerShell pre-command failures report the entry index and exit code or error category in the log.
- Long commands move the expand arrow beside the text and long output uses a bottom-center semicircular button to reduce empty space.
- The queue count and steering indicator and arrow are vertically centered between the toolbar and the input box.
- Queued images show thumbnails you can hover over to enlarge or click to open.
- With VS Code shell integration active the terminal omits exit-code delimiter lines and each command card shows its output and exit code.
- Independent tool calls run in parallel subject to approvals and a concurrency limit adjustable in Settings.
- Context Manager groups compaction and checklist and environment settings and defaults to sending only environment changes until a full refresh after compaction.
- Each workspace saves its own default Profile selected on the start screen.
- Experimental features have a separate settings page visible only when both usage and error reporting are enabled.
- About explains how usage reports support future public statistics and how error and warning reports help improve stability.
- Model lists support manual refresh and reuse cached results after restart and refresh on open only when missing or expired.
- OpenAI defaults to GPT-6.2 Sol and uses `xhigh` on supported models when thinking is enabled without a selected effort.
- The DeepSeek model list shows capabilities reported by the provider.
- Chat and Settings share usage refresh per Profile in each workspace and normally update every 60–72 seconds.
- The chat toolbar shows only the usage reading and stays blank after a first lookup failure while hover or click reveals errors.
- Capability Configuration groups Web Tools and image sources and retains each Profile’s bindings when image generation is off.
- MCP settings control workspace server defaults and opening a window or restoring a task skips automatic startup when MCP or the server is disabled.
- Disabling an MCP server for a workspace or task leaves established shared connections available to other tasks.
- The MCP quick menu and settings list connecting servers immediately without waiting for slow connections.
- MCP results detect embedded images and Markdown and let you switch views or copy the original text per result.
- Running MCP calls show elapsed time and timeout limits and stay collapsed across panel switches and incoming results when folded.
- Subagent MCP tool selection groups tools by server.
- Only subagents without an explicit Profile inherit the main task’s Act settings while an unavailable explicit Profile stops that subagent with an error.
- In narrow sidebars Activities gives the command environment name and execution mode their own line.
- In short message areas trajectory previews leave room for the expand and scroll buttons.
- Environment settings refresh on file changes and recheck external updates received during a save while keeping newer drafts.
- File operations expand while running and collapse on completion by default with line numbers and change markers in expanded edits.
- Narrow sidebars prioritize input and output and cache hit rate and keep the toolbar on one line with menus fitting the composer.
- The context bar renames “Durable” to “Cache prefix” and shows percentages in the details and compaction dialog.
- Follow-up questions offer 2–5 choices and accept typed answers and include all choices when copied.
- Checklists show total and per-item work time and pause timing while waiting for a reply and retain start and end times after archival.
- Focus Chain can remind the model to review progress by round or active time and check long-running items without pausing the task.
- Dline-specific changes use Apache 2.0-NC with its No Claude exclusion while the original Cline code keeps Apache 2.0.
- Moonshot settings use model selection and capability configuration and thinking level instead of a fixed API version option.
- Capability Configuration moves into the model configuration area instead of always being appended at the end of the form.
- Activities adds status and type filters for subagents and commands and MCP and skills and workflows.
- Environment updates can be set to send a full environment refresh every 1–256 rounds.
- Selecting MCP capabilities for a subagent can select or clear tools and resources per server.
- Approved checklists can be revised in place while keeping completed items and the list identity.
- Chat cards default to a 60vh maximum and report and plan and completion cards to 200vh with fixed titles and scrolling bodies only.
- Every scroll area uses the themed scrollbar by default instead of a white system scrollbar in dark themes.

### Fixed
- Fixed the missing Retry action after a 401 authentication rejection while these failures still skip automatic retry and allow a manual retry after fixing or switching the Profile.
- Output card borders and scroll positions no longer jump repeatedly as consecutive commands finish.
- Chat follows streaming replies and compaction summaries and holds your place when you scroll up.
- Image thumbnails appear again in the input queue and task header.
- Reopened tasks can use Explain Changes on a completion card even without a running session.
- Reopening a task loads earlier messages when the last page alone leaves too little content to scroll.
- Checkpoints no longer miss edits that preserve file size and modification time when file notifications are unavailable.
- Opening a task no longer initializes checkpoints or shows past errors while current failures show the full message with a retry action.
- Number input arrows in Settings follow the editor theme without a white patch in dark mode.
- Saving a Profile no longer lets an older settings response overwrite newer edits.
- Refreshing the remote MCP server list no longer overwrites unsaved edits.
- OpenAI image-only models no longer appear in the chat model list and can be selected separately under the image source.
- Responses streams record usage when they end with `response.completed` or `response.done`.
- Quota reset times in error messages use the local time zone.
- Antigravity usage queries now retry after temporary failures and keep the last reading and timestamp with an error.
- Moonshot models now declare native tool calling and pass the selected thinking effort to the request.
- Fixed a late write during task close re-claiming the database and preventing the task from resuming.
- DeepSeek also recognizes and executes DSML tool calls written in reply text outside native tool mode.
- Stale checkpoint shadow index locks are removed and retried automatically after a restart.
- Concurrent OAuth token refreshes for the same MCP server no longer overwrite each other’s sign-in state across windows, and a transient refresh failure keeps the saved credentials.

## [0.15.0]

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
- Reopening a long conversation makes earlier messages and task controls available sooner.
- With reuse enabled, VS Code opens one terminal on demand named `Dline` followed by the task ID, reuses it only within that task, and lets you cancel commands waiting for it.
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
- File operations expand while running and collapse on completion by default, with line numbers and change markers in expanded edits.
- Narrow sidebars prioritize input, output, and cache hit rate, keep the toolbar on one line, and fit menus to the composer.
- The context bar renames “Durable” to “Cache prefix” and shows percentages in the details and compaction dialog.
- Follow-up questions offer 2–5 choices, accept typed answers, and include all choices when copied.
- Checklists retain start and end times after archival and reopening.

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

## [0.14.5]

### Added
- The Antigravity provider uses your local `agy` sign-in and runs tools through Dline in standard mode, with optional tool delegation to `agy` for subagents under Dline’s approval settings.
- Antigravity Profiles offer model-specific reasoning effort, five-hour and weekly quotas, and cost estimates based on custom prices.
- Main tasks and standard subagents stop a repeating reply or reasoning stream and automatically continue the task.
- General settings add a stream idle timeout in seconds (120 by default); when a model response produces nothing within that window, Dline stops the request and sends it again.
- General settings add a switch for automatic retries after quota exhaustion, and the quota card shows recheck and recovery status.

### Changed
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
- The quota bar clears previous readings when switching models, Profiles, or modes.
- Task and subagent metrics hide zero-cost amounts.
- Switching from Plan to Act with an empty input continues a task awaiting feedback on a plan, question, or report.
- Switching modes from history applies to the selected task and respects locks held by other windows.
- Tasks continue after a successful manual `/compact`.
- Manually restoring a checkpoint pauses the task until you select Resume to send the next request.
- Tasks that change workspace files show View Changes and Explain Changes as soon as they finish.
- Explain Changes on a completion card reads only that task's snapshots for the selected completion interval and shows inline comments in the VS Code diff editor.
- Antigravity tasks and ACP subagents no longer show confirmed quota failures as ordinary replies.
- On Windows, warm PowerShell terminals use the configured launch settings.
- Profile tooltips show the effective model ID, context window, and prices.
- Local absolute paths, `file://` URIs, and `#L` line-fragment links in Markdown open in VS Code at the target line.
- Subagent views show the timeout used for that run.
- Healthy telemetry endpoints continue receiving live data when a local endpoint or organization log replay fails.
- OpenCode Go 5-hour quotas participate properly in quota bar and settings summary selection.
- OpenAI Codex (ChatGPT Subscription) recovers cleanly from expired refresh tokens, keeps main usage visible when reset-credits requests fail, and displays `Plus`, `Pro 100`, `Pro 200`, and `Pro 500` plan tiers accurately.
- Released ACP child processes are no longer recorded as busy, so idle cleanup starts at the actual release time.

## [0.14.4]

### Added
- Z.ai GLM models now execute tool calls written as `<tool_call>` markers in reply text instead of printing them as prose.
- Hovering the task header now displays the full task text and Task ID.
- The environment details block now includes a Workspace Recovery section showing whether checkpoints are enabled.
- Added GitHub and X project links to the bottom of About and What's New.

### Changed
- GPT-6.2 models on the OpenAI Responses API (OpenAI and ChatGPT Subscription) now send the system prompt in a `developer` input item and inherit it across WebSocket continuations to preserve prompt caching.
- Moved Responses WebSocket transport out of API Format onto an explicit "Use WebSocket transport" option on OpenAI and ChatGPT Subscription Profiles, with legacy profile migration and automatic full-context or HTTP fallback.

### Fixed
- Fixed completed read-only tool rounds occasionally failing to collapse into activity folds and splitting adjacent fold blocks.
- Fixed parallel native tool calls with identical tool name and arguments in the same round being deduplicated and dropped.
- Fixed completion checkpoint hashes failing to attach to their target message row when unsettled tool previews are withdrawn concurrently.
- Fixed checkpoint divider rows leaving blank trailing space to the right of shifted Compare/Restore buttons.
- Fixed queued and steering inputs being blocked, delayed, or falsely rejected as full while a task is working or compacting, with clearer refusal feedback.
- Fixed TaskHeader cumulative input token counts undercounting on very long tasks, and preserved the legacy-import degraded marker on read-only history opens.
- Fixed resuming very long tasks timing out or crashing the extension host with out-of-memory errors.
- Fixed restoring a checkpoint from a history or unlocked view timing out, and surfaced an immediate read-only notice when another window holds the lock.
- Fixed context or rate-metrics compaction on one long task blocking new tasks and panel refreshes across the workspace.
- Fixed task resume and state updates clearing global Rules, Workflows, Skills, and Subagents lists.
- Fixed models treating project-internal operations such as dependency installs as hard-stop external operations that repeatedly stalled tasks.
- Fixed API Rate History timing out on long tasks and returning empty before an opened History task finished hydrating metrics.
- Fixed capability switches being pruned as orphans after incomplete scans or differing scope key formats.
- Fixed capability panels occasionally stalling when a JSONL lock file remained after a failed read.
- Fixed the task panel title not matching the latest TODO progress.
- Fixed collapsed subagent rows reporting 0/N tools instead of the real active count.
- Fixed the chat view failing to return to the live tail after sending replies or steering input.
- Fixed the TaskHeader hover card opening on click-focus or layout shifts and obscuring adjacent header controls.
- Fixed model capability and reasoning-effort defaults drifting, persisted Hosted Search per Profile, and hid Add Tier under flat pricing.
- Fixed custom Profile `modelInfo` overrides without an explicit `id` being discarded when loading Profiles.
- Fixed ChatGPT Subscription WebSocket continuation fallback dropping prior conversation turns instead of resending full context.

## [0.14.3]

### Changed
- Conversation trajectory and floating navigation controls appear when the chat scrolls instead of when messages are hovered, preserving the existing hold duration, previews, and keyboard controls.

## [0.14.2]

### Added
- Added GPT-6.2 Astra, GPT-6.2 Sol, and GPT-6.1 Terra, with OpenAI API price bands and separate ChatGPT subscription metadata.
- OpenAI-compatible and ChatGPT Subscription remote models without declared reasoning levels offer thinking enabled by default and compatible effort choices, leaving the endpoint default unchanged when no effort is selected.
- New minor versions in OpenAI, ChatGPT Subscription, Anthropic, and Claude Code can inherit cache and thinking capabilities from the nearest older catalog declaration in the same family.
- Anthropic models without a declared or inherited thinking mode allow manually enabling and selecting Effort or Budget.

### Changed
- The root CHANGELOG.md and English entry hold only current notes, with one history file per language, shared extraction, and explicit archiving commands.
- Subagent capability tabs show active counts against directory totals, mark inactive choices in red, hide Skill and Workflow file paths, and use subtly differentiated theme backgrounds.

### Fixed
- Activity summaries keep failed counts in parentheses within each category's total instead of adding separate failure entries.
- Kill-command rows fold with finished activity once their target command has ended, while running, unknown, and interactive rows remain visible.
- Completed context compactions are counted separately from other operations.
- Fixed a file-lock recovery issue where the previous holder could interfere with the new holder.
- Fixed absent cache metadata being treated as disabled for OpenAI, OpenRouter/Cline, AIhubmix, Vercel, LiteLLM, OCA, and Anthropic/Claude Code, preserving explicit opt-outs and consistent defaults in settings and requests.

## [0.14.1]

### Added
- Switch between English and Chinese, following VS Code by default or choosing manually; model response language is independent, with Auto following the user's language.
- Added the OpenCode provider: use paid text models in one Profile with a pay-as-you-go balance or Go, Go Plus, and Go Teams subscriptions, choosing OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages.
- Subagents support automatic compaction: with Auto Compact enabled, they summarize context using the existing settings and continue instead of being forced to finish at 80% usage; summaries stay in memory for the current run only.
- Named subagents can select Rules, Skills, Workflows, and MCP independently of the parent task's selections and tool allowlist; rules apply directly, skills and workflows load on demand, and approvals still apply.

### Changed
- DeepSeek pricing follows the current Beijing-time day: weekday details group peak rates first with merged interval headings, then default off-peak for "Other times", with colors matching the actual timeline; weekends and public holidays show full-day off-peak rates, retaining distinct price sets and context bands.
- View and edit model prices as flat rates, context bands, or time-of-day schedules; custom Base URLs for OpenAI and Anthropic expose pricing strategies, and unpublished prices no longer appear as zero.
- Provider pricing tier numbers appear in group headings instead of being repeated in field labels, while accessible names still distinguish each tier.
- Thinking effort options in settings and the task toolbar keep English labels such as `Low`, `High`, and `Max`; surrounding labels and help follow the interface language without changing the selected or saved effort.
- The chat trajectory and scroll-to-top/bottom buttons appear on message-area hover and remain visible and clickable for one second after leaving before fading; re-entry cancels hiding, keyboard focus keeps them usable, and scroll-direction, bottom-hiding and jump behavior are unchanged.
- A subagent card's TASK and TOOLS sections can stay expanded and scroll independently without a long task being squeezed out by the tool list.
- Numeric cache-hit percentages use the Cache label, and the trajectory numbers completed phases; the chart's cache-hit-rate meaning is unchanged.
- Thinking supports basic Markdown, follows the newest line while streaming, pauses when you scroll up and resumes at the bottom; clicking text no longer folds it or opens images or files.
- Remote model lists are cached for 30 minutes per catalog and connection in the extension process, refreshing on the next access after expiry without repeated requests during the window, including after failures.
- Subscription usage shows only provider readings without filling unreported daily totals from local tokens; undeclared model capabilities appear as Unknown.
- Omitted optional subagent capability fields or legacy empty arrays `[]` select no additional capabilities; clearing a category removes its field when saved, while omitted or empty `tools` still uses the default tool set.
- Report Bug requests temporary diagnostic authorization before the preview; failure still allows an ordinary GitHub issue, and unchecking discards that authorization.
- Local Web Fetch retrieves content by URL without an ineffective analysis `prompt`; local search no longer claims extra AI analysis.
- The VS Code Marketplace stable extension uses separate sidebar, panel, and command IDs instead of sharing UI registrations with development builds and Insiders; existing shortcuts are retained, while configuration and task files keep their shared locations.
- Extension stores show the English changelog by default, and packages include only that single English changelog.
- New tasks open independent message stores and the journal concurrently and refresh accepted input and titles without waiting for a later model reply.

### Fixed
- Settings still save automatically and Done only closes the page without waiting or saving again; failed Profile saves show an error and reload saved values while keeping the editor usable, and consecutive pricing edits no longer lose values.
- Fixed closing a task leaving Thinking controls on the home screen and preventing new tasks; a task whose title is still loading keeps its task view and Close action.
- Fixed missing trajectory turns, incorrect counts, and misplaced jumps with repeated or out-of-order timestamps; a missing target preserves the current message window.
- Fixed the trajectory overlapping floating buttons and checkpoint Compare/Restore actions; short message areas place floating buttons side by side, while long trajectories still scroll internally to the last turn.
- Fixed queued input appearing on the wrong side of compaction cards, keeping the same order after reopen.
- Fixed task-header costs after billing-currency changes by showing the newest currency-labelled segment; OpenCode-reported costs retain the model's billing currency.
- Fixed TODO progress capture, recovery, and reminder cadence: progress saves and refreshes the header promptly, indented completions advance phases, and external edits survive; rejected updates show a concise reason rather than model instructions, and progress mistakenly passed to the completion tool does not change its completion decision.
- Local web search reports engine refusals, rate limits, and DuckDuckGo challenge pages instead of treating them as searches with no matches.
- Fixed errors from missing editor options when opening images and other custom-editor files.
- Marketplace icons and demo GIFs use direct GitHub raw-file links, reducing loading failures caused by web-page redirects.
- Fixed scrolling back through long chats being repeatedly pulled back after earlier messages load, and visible jumps while browsing history during streaming; scroll-to-top/bottom and automatic following are unchanged.
- Fixed leftover file locks preventing temporary support telemetry deletion.
- Fixed running subagents showing an approval request instead of their execution status.
- Fixed automated foreground commands revealing the terminal and stealing chat input focus, redirecting an unsent draft into the shell.
- Removed the fixed pre-save delay after file writes and replacements are approved, avoiding prolonged unsaved edits when a task is restored.
- Fixed missed rule-file changes after creating a Rules directory on Linux, which prevented frozen-prompt update warnings from appearing.
- Fixed concurrent edits timing out while waiting for focus on an already visible diff, and saving one file closing another task's diff view.

## [0.14.0]

### Added
- Switch between English and Chinese, following VS Code by default or choosing manually; model response language is independent, with Auto following the user's language.
- Added the OpenCode provider: use paid text models in one Profile with a pay-as-you-go balance or Go, Go Plus, and Go Teams subscriptions, choosing OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages.
- Subagents support automatic compaction: with Auto Compact enabled, they summarize context using the existing settings and continue instead of being forced to finish at 80% usage; summaries stay in memory for the current run only.
- Named subagents can select Rules, Skills, Workflows, and MCP independently of the parent task's selections and tool allowlist; rules apply directly, skills and workflows load on demand, and approvals still apply.

### Changed
- DeepSeek pricing follows the current Beijing-time day: weekday details group peak rates first with merged interval headings, then default off-peak for "Other times", with colors matching the actual timeline; weekends and public holidays show full-day off-peak rates, retaining distinct price sets and context bands.
- View and edit model prices as flat rates, context bands, or time-of-day schedules; custom Base URLs for OpenAI and Anthropic expose pricing strategies, and unpublished prices no longer appear as zero.
- Provider pricing tier numbers appear in group headings instead of being repeated in field labels, while accessible names still distinguish each tier.
- Thinking effort options in settings and the task toolbar keep English labels such as `Low`, `High`, and `Max`; surrounding labels and help follow the interface language without changing the selected or saved effort.
- The chat trajectory and scroll-to-top/bottom buttons appear on message-area hover, stay usable with keyboard focus, and fade after both leave; scrolling first is no longer needed.
- Thinking supports basic Markdown, follows the newest line while streaming, pauses when you scroll up and resumes at the bottom; clicking text no longer folds it or opens images or files.
- Remote model lists are cached for 30 minutes per catalog and connection in the extension process, refreshing on the next access after expiry without repeated requests during the window, including after failures.
- Subscription usage shows only provider readings without filling unreported daily totals from local tokens; undeclared model capabilities appear as Unknown.
- Omitted optional subagent capability fields or legacy empty arrays `[]` select no additional capabilities; clearing a category removes its field when saved, while omitted or empty `tools` still uses the default tool set.
- Report Bug requests temporary diagnostic authorization before the preview; failure still allows an ordinary GitHub issue, and unchecking discards that authorization.
- Local Web Fetch retrieves content by URL without an ineffective analysis `prompt`; local search no longer claims extra AI analysis.

### Fixed
- Settings still save automatically and Done only closes the page without waiting or saving again; failed Profile saves show an error and reload saved values while keeping the editor usable, and consecutive pricing edits no longer lose values.
- Fixed closing a task leaving Thinking controls on the home screen and preventing new tasks; a task whose title is still loading keeps its task view and Close action.
- Fixed missing trajectory turns, incorrect counts, and misplaced jumps with repeated or out-of-order timestamps; a missing target preserves the current message window.
- Fixed the trajectory overlapping floating buttons; short message areas place buttons side by side, while long trajectories still scroll internally to the last turn.
- Fixed queued input appearing on the wrong side of compaction cards, keeping the same order after reopen.
- Fixed task-header costs after billing-currency changes by showing the newest currency-labelled segment; OpenCode-reported costs retain the model's billing currency.
- Fixed TODO progress capture, recovery, and reminder cadence: progress saves and refreshes the header promptly, indented completions advance phases, and external edits survive; rejected updates show a concise reason, and progress mistakenly passed to the completion tool does not change its completion decision.
- Local web search reports engine refusals, rate limits, and DuckDuckGo challenge pages instead of treating them as searches with no matches.
- Fixed errors from missing editor options when opening images and other custom-editor files.
- Marketplace icons and demo GIFs use direct GitHub raw-file links, reducing loading failures caused by web-page redirects.

## [0.13.2]

### Added
- Added English/Chinese interface switching (following VS Code by default) and automatic model response language

### Fixed
- Marketplace listing icons and demo GIFs load directly from GitHub's raw files, reducing loading failures caused by web-page redirects.

## [0.13.1]

### Added
- Subagents support automatic compaction: with Auto Compact enabled, they summarize context using the existing compaction settings and keep working instead of being forced to finish at 80% usage; summaries stay in memory for the current run only
- Named subagents can select Rules, Skills, Workflows, and MCP independently of the parent task's selections and tool allowlist; rules apply directly, skills and workflows load on demand, and MCP selections use exact tool names and resource URIs; mandatory remote capabilities, the subagent's own tool gates, and approvals still apply

### Changed
- DeepSeek pricing charts follow the current day in Beijing time: weekends and public holidays show off-peak rates all day, weekdays show their actual peak/off-peak intervals, and windows are named by rate and time instead of numbers
- Provider pricing tier numbers now appear in group headings instead of being repeated in price field labels, while accessible names still distinguish each tier
- Defaults for optional subagent capability fields such as `skills` changed: omitting `skills` used to mean all skills were visible, while now omitting a field or using a legacy empty array `[]` selects no additional capabilities; clearing a category removes that field when saved instead of writing an empty array, and omitted or empty `tools` still means the default tool set

### Fixed
- Fixed cases where closing a task left task Thinking controls on the home screen and blocked new tasks; a task whose title is still loading keeps its task view and Close action instead of showing the home screen
- Fixed missing turns, incorrect counts, and misplaced trajectory jumps when message timestamps repeat or arrive out of order; a missing target leaves the current message window intact.
- Fixed queued input appearing on the wrong side of compaction cards; reopening the task keeps the same message order.
- Fixed task-header costs after billing-currency changes by showing the newest currency-labelled cost segment; OpenCode-reported costs retain the model's billing currency.
- Local web search reports engine refusals, rate limits, and DuckDuckGo challenge pages instead of treating them as searches with no matches.
- Fixed errors caused by missing editor options when opening images and other files handled by custom editors.
- Rejected TODO progress updates show a concise reason instead of printing the model's corrective instructions into the conversation.

## [0.13.0]

### Added
- Added the OpenCode provider: one Profile covers its paid text models on a pay-as-you-go balance or a Go, Go Plus, or Go Teams subscription, and the same model is reachable through OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages; the plan decides which models and prices apply

### Changed
- Remote model lists are cached for 30 minutes in the current extension process per catalog and connection; the next access after expiry refreshes them, and failures do not trigger repeated requests within the window
- Subscription usage shows the provider's own readings without filling unreported daily totals from local tokens

### Fixed
- Settings still save automatically, while Done only closes the page without waiting, saving again, or blocking exit after a save failure
- Failed Profile saves show an error and reload the saved values without removing the editor or retrying the failed write when the page closes
- Fixed model pricing configuration and rendering: DeepSeek shows an editable time-of-day price chart, OpenAI and Anthropic expose pricing strategies after a custom base URL is enabled, and consecutive input no longer loses values
- Improved Thinking reading: basic Markdown layout, follow the newest line while content streams, pause following when you scroll up and resume at the bottom, and no more folding, image loading or file opening from clicking the text
- Fixed TODO progress capture and restore: plan, Q&A and report progress save and refresh the header right after they are shown, indented completed items advance the next phase, and external edits are no longer overwritten by stale progress
- `attempt_completion` now ignores a mistakenly supplied `task_progress` and says so, deciding completion only from the list as it stood before the call
- Fixed the reminder cadence after a TODO list completes: reminders on the first two rounds, then at the configured interval, without repeated reports or retries advancing it again
- Local Web Fetch drops the ineffective `prompt` argument and fetches page content from the URL only; local search no longer claims to provide extra AI analysis
- Fixed the bulk toggle for activity folding: expanding all no longer collapses blocks that were already open, and no dead button appears when nothing can be expanded
- Fixed the display of consecutive reads when messages are folded: an older finished prefix stays folded while a new read is still running
- Fixed the elapsed time and TPS missing from folded headers: completed requests and usage revisions refresh the statistics, bounded retries cover temporary failures, and the last usable figure is kept
- Report Bug requests a temporary diagnostics authorization before the preview appears, a failed request does not block the ordinary GitHub issue, and unchecking discards the matching authorization

## [0.12.2]

### Added
- Conversation trajectory rail: while the chat scrolls, a column of short bars appears on the right, one per user turn; hovering previews that turn's message, round count and tool calls, and clicking jumps to the message even when it is not loaded yet; the rail follows checkpoint restores and context compaction

### Changed
- Subagent cards start collapsed; click the header to expand one
- Each terminal partition keeps one idle terminal warm
- The Account rollout applies only while both usage statistics and error reporting are on, and turning either off leaves it at once
- A model is custom only by its settings: Use custom model ID with a typed ID, or Custom in the Bedrock list; usage statistics and error reports name every model by its normalized ID, custom models included
- Error reports send only the failure and runtime health events they list: a failed provider request is reported once, while expected cancellations and warnings stay on the device
- Telemetry follows contract revision 5, with usage statistics and error reports sharing one consent flow and standard OTLP channels
- Report Bug's temporary diagnostics authorization is issued by the service, and a failure never prevents opening the issue
- Usage statistics send at most every 10 minutes and error diagnostics at most every 5 minutes, following the time the service names for the next batch; after a rate limit or pause both wait as the service asks or exponentially, independently
- Rollout checks run once an hour on ordinary builds and every 5 minutes on development builds
- Error diagnostics merge duplicate events and record counts and first and last time, dropping records beyond the device and request limits and reporting how many
- Only the Account and Worktrees rollout switches remain: Web tools follow only the Web Tools switch, and OpenAI Responses WebSocket is no longer a rollout
- Usage reporting retries after 30 minutes and once at each window start instead of stopping for good
- Opening a history task shows the full-width Resume button in the footer again, and the composer's merged action button still resumes the task
- Error reporting is on by default and sends only event names, severities and short codes, never error messages, stack traces, paths or identity; it can be turned off in Settings → About
- Usage statistics describe each provider and model in more detail: failed and cancelled requests, cache and reasoning tokens, time to first output, output time, request duration, failure classes and automatic retries, without the per-request cost metric
- Error reports name providers and models the same way as usage statistics, and add the error class, HTTP status and duration of a failed request plus the build and editor family
- Dline no longer copies Cline data at startup
- Rollout checks are shared across the machine
- `${env:VAR}` in an MCP configuration resolves from the value saved for that server, then from the process environment, asking in a masked box when neither exists; each server row gains "Clear Saved Variables"
- Account is a rolled out feature and hidden by default: the onboarding sign-in choice, sidebar Account button, account page and Provider account cards appear only while the rollout is on
- The composer's send, resume, queue, and cancel actions are merged into one action button
- Images in a message are referenced in place with `<image_ref>`, and their pixels are sent after the message
- Resources attached to queued entries and sent messages are shown as chips that open the resource
- For models that accept image input, images read by `read_file` or generated by `generate_image` are returned inside the tool result
- Added `Ctrl + Alt + S` to queue the composer draft as steering input, delivered at the running turn's next tool boundary
- Added the "Load MCP Tools on Demand" setting, on by default: MCP tool definitions are no longer sent with each request, and the model picks tools from a catalog grouped by server and loads a schema with `load_mcp`
- The context window panel lists MCP tool definitions as their own item
- When a model refuses a request as longer than its context window, the oldest settled history is truncated and the request resent at once, spending no automatic retry, until it fits
- MCP call rows keep the tool name as a fixed title while the description and arguments scroll beneath it
- In-work replies and phase reports are two clearly distinct minimal rows
- Tooltips open after the pointer rests for 1 second, and still appear at once for keyboard focus
- Paths in tool rows, file cards and in-progress hints are shown relative to the workspace
- A call waiting for approval shows its full card only in the approval panel, and appears in the chat once approved or rejected
- The DeepSeek Flash model ID is renamed to `deepseek-flash` and accepts image input
- Idle tasks no longer pay periodic CPU
- Consecutive read-only rounds fold into one row that expands by round, and ends at a file change, command, approval or error
- Added usage telemetry to `otel.dline.cc`, on by default and switchable in Settings → About
- The "Dline: Reconstruct Task History" command only adds missing tasks and removes entries whose folder is gone, keeping the rest as they were
- Continuing an existing task after the upgrade keeps its conversation as it was, and a task from before the upgrade may reopen as interrupted and continue through Resume or a new message
- Per-task storage moves to separate messages, activities and metrics databases, importing earlier files on first open
- A task already open in another window is read-only here until you take it over with force unlock
- Removed the deprecated per-mode OCA/OpenRouter model settings, so continued tasks use the selected Profile's default reasoning effort
- Context compaction uses the provider's official input count or a calibrated estimate, counting images and documents separately
- Subagent costs use the effective model's billing currency, showing the currency code when it is unknown

### Removed
- PostHog product analytics and error tracking are removed, and builds no longer inject their API keys
- After the upgrade, unsent telemetry queues, an unused pairing code and earlier authorization tokens are deleted rather than migrated or sent

### Fixed
- VS Code Terminal returns stdout and exit codes reliably on WSL/Linux bash and Windows PowerShell; new tasks prewarm a terminal, cold terminals wait for Shell Integration, and sequential commands no longer create a replacement terminal for every run
- Commands waiting for a warm terminal at the same time are no longer given the same terminal, and a command in a reused terminal no longer keeps showing as running after it finished
- The kill command row follows the target command's actual state instead of always saying a termination was requested
- The browser session card is organized by round, counting calls by kind and linking each action to its page
- The browser session header reports the actual state instead of always saying Dline is using the browser, and screenshot results are never shown as base64 text
- Fixed remote MCP servers registering new OAuth clients repeatedly: windows and overlapping connections share one registered client and its tokens
- An MCP server with a connection error always offers Retry Connection, offers Authenticate beside it on 401, and names the reason for a network failure
- Fixed project MCP servers (`.agents/mcp`) having no switch, which now applies to the current workspace without changing the descriptor file
- Fixed `${env:VAR}` values being shown expanded and written back, so the configuration keeps the original references
- Fixed the MCP variable input box appearing before Dline was opened, and the approval card showing an empty server name
- Fixed remote MCP servers that require OAuth failing to authenticate, using the same flow as the Codex and Claude Code sign-ins
- Documentation links for MCP, rules, workflows, hooks, terminal and auto-approve now open docs.dline.cc, and the extension homepage is dline.cc
- A manual `/compact` shows one card per compaction, and accepting the summary waits for your input instead of sending an empty message
- Typing only `/compact` while a dialog waits compacts right away, and the dialog waits again after the summary is accepted or stopped
- Typing only `/compact` while the task works writes the summary beside the work in progress, and the next request waits for your acceptance
- The header compact button works while the task runs and only compacts, without answering a dialog or resuming a task
- Fixed the context bar dropping sharply when a compaction request is sent, the compaction failure card lingering, and two checkpoints appearing side by side after compaction or retry
- Fixed file checkpoints staying disabled after a reopen, and many checkpoints going missing
- Fixed a round's checkpoint appearing below its tool rows next to the following round, and checkpoints from several edits in one turn collecting as blank rows
- Fixed the input queue failing to open, doing nothing in a reopened task, showing the auto-approve bar through it, and delaying accepted changes
- Fixed image chip thumbnails disappearing, chips not opening on click, a duplicate thumbnail under a sent message, and `read_file` returning no image to the model
- Fixed pasted images sharing a name, resource record files being attached as input, and a format badge wrapping onto two lines
- Fixed pasting an image in a read-only history task and pressing Resume failing to send it
- Fixed a long conversation shaking at the bottom, a task reopened after an abnormal exit not staying at the bottom, and a panel returning to an older position when shown again
- Fixed the first message in a task opened from History clearing the chat, and tasks with more than 500 messages failing when a deferred hosted call was resumed
- Fixed tool groups jumping while later rounds run, by closing each group at its request round
- Fixed a tool call that needs approval showing two cards, so one call stays one row from preview to result
- Fixed Thinking from the same turn appearing after a turn-ending card, duplicate cards after a retry, and the follow-up question card rendering inside the reply
- Fixed API error cards carrying their own Retry Request button, the Retry prompt showing only the raw error, and a rejected key still offering Retry
- Fixed a failed API request leaving only Retry / Start New Task with no error card
- Fixed long `attempt_completion`, `qna_respond` and `generate_report` output appearing only at the end, duplicating, or disappearing after reopen
- Fixed long cards such as `attempt_completion` losing their internal scrolling to the chat
- Fixed commands staying Running with no Cancel button in the Activities panel
- Fixed the task header's cumulative cost being lower than in the task history list
- Fixed a setting changed in one window not reaching another open window
- Fixed task history losing tasks when the Documents folder has been moved
- Fixed the `rename` tool failing when the target file was not open in an editor
- Fixed only some mid-stream disconnects being retried, and upstream HTTP/2 stream errors failing ordinary tasks and subagents outright
- Fixed a transient failure while preparing a request surfacing at once as `API Request Failed`
- Fixed a completed, already billed reply being discarded when the model produced only hidden reasoning
- Fixed encrypted or redacted reasoning leaking into visible text
- Fixed a `.agentignore` in a nested directory being ignored
- Fixed the slash command and @ mention menus closing when focus moves to another window
- Fixed LaTeX formula blocks using several commands failing to typeset
- Fixed native MCP function names carrying a per-process random server identifier
- Fixed new files being saved with CRLF when Background Edit is on
- Amounts in yuan show ¥ everywhere, and an unlisted currency shows its code
- Fixed Stable and Insiders showing two action sets or one extension failing on duplicate IDs when both are installed
- Fixed one window holding remote usage telemetry so other builds could not report
- Fixed a subagent reporting five empty responses instead of the provider's actual error
- Close Task cancels the commands and subagents still running in the task
- Fixed messages sent after a task completed but before the reply box was ready being refused

### Release
- Each Insiders run keeps only the latest draft and shows the current cumulative dev changes; pre-release and production notes come from the matching changelog version section and fail when it is missing or empty

## [0.11.2]

### Added
- Conversation trajectory rail: short bars on the right preview each user turn and jump to the message, and the rail follows checkpoint restores and compaction

### Changed
- Subagent cards start collapsed
- The Account rollout applies only while both usage statistics and error reporting are on

### Removed
- PostHog product analytics and error tracking are removed
- After the upgrade, unsent telemetry queues and earlier authorization tokens are deleted

### Fixed
- VS Code Terminal returns stdout and exit codes reliably on WSL/Linux bash and Windows PowerShell, and new tasks prewarm a terminal

## [0.11.1]

### Changed
- Usage statistics use a structured request body, aggregated by purpose, model and provider with the remainder merged, covering up to 60 active minutes per batch
- Usage statistics and error diagnostics send on their own schedules, following the time the service names for the next batch and waiting as the service asks or exponentially, independently
- Rollout checks run once an hour on ordinary builds and every 5 minutes on development builds
- Error diagnostics merge duplicate events, record counts and first and last time, and report how many records were dropped

## [0.11.0]

### Changed
- The Account rollout reaches only devices that report usage statistics, only Account and Worktrees remain as rollout switches, and Web tools follow only the Web Tools switch
- Error reporting is on by default and sends only event names, severities and short codes, while usage statistics add failed and cancelled requests, cache and reasoning tokens, time to first output, request duration, failure classes and retries
- Error reports name providers and models the same way as usage statistics and add the error class, HTTP status and duration of a failed request
- Usage reporting retries after 30 minutes or at the next window start, and rollout checks are shared across the machine
- Dline no longer copies Cline data at startup
- `${env:VAR}` in an MCP configuration resolves from the value saved for that server, asking in a masked box when neither exists, and each server row gains "Clear Saved Variables"
- Account is a rolled out feature and hidden by default
- The composer's send, resume, queue, and cancel actions are merged into one action button
- Images in a message are referenced in place with `<image_ref>`, and attached resources are shown as chips
- For models that accept image input, images read by `read_file` or generated by `generate_image` are returned inside the tool result
- Added `Ctrl + Alt + S` to queue the composer draft as steering input
- Added the "Load MCP Tools on Demand" setting, on by default, which stops sending full MCP tool definitions with each request
- The context window panel lists MCP tool definitions as their own item
- A request longer than the context window truncates the oldest settled history at once, spending no automatic retry
- MCP call rows keep the tool name as a fixed title while the description and arguments scroll
- In-work replies and phase reports are two clearly distinct minimal rows
- Tooltips open after the pointer rests for 1 second
- Paths in tool rows and file cards are shown relative to the workspace
- A call waiting for approval shows its full card only in the approval panel
- The DeepSeek Flash model ID is renamed to `deepseek-flash` and accepts image input
- Idle tasks no longer pay periodic CPU
- Consecutive read-only rounds fold into one row
- Added usage telemetry to `otel.dline.cc`, on by default
- The "Dline: Reconstruct Task History" command only adds missing tasks
- A task from before the upgrade may reopen as interrupted and continue through Resume
- Per-task storage moves to separate messages, activities and metrics databases
- A task already open in another window is read-only here
- Removed the deprecated per-mode OCA/OpenRouter model settings
- Context compaction uses the provider's official input count or a calibrated estimate
- Subagent costs use the effective model's billing currency

### Fixes
- Fixed a round's checkpoint sometimes appearing below the round's tool rows, right next to the following round's checkpoint

### Release
- Each Insiders run keeps only the latest draft; pre-release and production notes come from the matching changelog version section and fail when it is missing or empty

## [0.10.0]

0.10.0 is the production version number for the 0.9.4 content, because the registry already held a 0.9.4 pre-release; everything below under 0.9.4 is included in this release.

### Fixes
- TPM counts only the output tokens returned by the API; prompt and cache tokens no longer inflate the rate
- A TODO list is no longer treated as modified after its formatting is normalized
- The composer scrollbar track and maximum height are fixed, so a long input keeps its scrollbar visible within the available height

### Release
- Version rules: production releases use an even minor, pre-releases an odd minor, and Insiders follows the pre-release; packaging rejects a release tag with the wrong parity
- Registry publication currently targets Open VSX only, and a version already held by the other track fails instead of reporting a false success

## [0.9.4]

### Features
- Parallel tool calls: calls in one turn that need no manual approval can run concurrently, calls needing approval are confirmed one at a time, and the maximum is configurable
- `use_subagents` accepts up to 32 subagents per call with their own agent, Profile and timeout, and queues the rest beyond the parallelism limit
- Claude Code Profiles sign in with OAuth and reach the Anthropic Messages API directly, optionally sending a Claude Code billing attribution header
- Anthropic and Claude Code declare hosted Web Search and Web Fetch when supported, and a forced remote mode never silently falls back to local
- The built-in catalog adds Claude Opus 5.5 as the default for Anthropic and Claude Code
- New bilingual documentation and branding: English at the site root, Simplified Chinese under `/zh-cn/`, with the new icon and mascot
- Any file pasted or dropped into the composer is attached as text besides images, PDFs, Word and Excel, and binary content is refused

### Changed
- Subscription usage identifies quota windows and snapshot age and counts Dline's own daily input and output tokens locally
- History tasks load through a lightweight read-only window that keeps their Profile, lock notice and subagent metrics
- Command logs and shell diagnostics live in the task's temporary directory and are cleaned under a per-task size budget
- Migration from Cline no longer imports history that Dline cannot open or restore
- When you switch models, earlier readable reasoning becomes ordinary context, and encrypted reasoning and response IDs are no longer sent to the new model
- `dev-vX.Y.Z` pre-releases publish through the production extension's Marketplace pre-release track, while Insiders stays a separate extension
- System prompt changes strengthen proactive Skill and Workflow invocation
- `spawn_task` always needs manual approval, while YOLO and approve-all still allow it
- Reading, searching and writing inside the current task's temporary directory no longer asks for approval
- Web Fetch, Web Search and code execution cards expand and collapse from their headers

### Fixed
- Fixed request-level approval appearing merely because hosted Web capabilities were declared
- Fixed `generate_image` losing its title, prompt or image card on approval, rejection or reopen
- Fixed reasoning from another protocol being replayed as Anthropic thinking after a provider switch
- Fixed a task close failure showing no notice and a reopened task showing a stale reply draft
- Fixed duplicate approval and input submissions, stacked failure cards from automatic retries, and cards folding early while a command streams
- Fixed listeners and log streams not closing after a command ends, fails to start or is cancelled
- Improved `replace_in_file` diagnostics, naming the delimiter, SKIP, line labels and the first difference
- Fixed a Profile switch leaving stale provider replay state or inconsistent queued input
- Fixed history restore briefly returning to the home screen or leaving an unusable Resume view
- Improved the first paint of an opened or restored history task, showing the message window before secondary hydration
- Fixed the task view remaining after the current task was deleted and confirmed
- A Webview render failure now shows a recoverable error surface instead of only a blank screen
- Fixed hosted tools returning `pause_turn` or arriving after client tool calls failing to continue
- Fixed one failing Git tracker losing every checkpoint in a multi-root workspace
- Fixed Marketplace README links and images following the default branch
- Fixed hosted Web Search and Web Fetch calls and results not reaching later context
- Fixed an attached PDF being truncated into text instead of sent as a native document
- Fixed dropped or pasted PDFs and similar files not being attachable from the composer
- Fixed long composer text being truncated with no scrollbar
- Fixed images and PDFs in feedback entering the context as base64 text
- Fixed slash commands typed in a completion or follow-up reply being sent as plain text
- Fixed the `new_task` handoff skipping the approval or feedback card
- Fixed a manual compaction failing when resuming a task or when no summary was available
- Improved compaction reliability, retrying correctable failures and showing the reason on the card
- Fixed a tool result from just before auto-compaction being resent as an orphan or lost from history
- Fixed the newest reply not appearing while messages grow quickly, and the reading position jumping in a long history
- Fixed an interrupted command still showing Running with Cancel after reopening a history task
- Fixed switching Plan/Act mode while a completion confirmation waited, which lost the typed draft
- Fixed terminal prewarm moving keyboard focus into the editor and typing into an open file

## [0.9.3]

### Features
- Expanded OpenAI Codex support: dynamic model discovery, Responses over HTTP and WebSocket, hosted Web Search, reasoning and Service Tier controls, plus shared account quota and rate-limit actions
- OpenAI and Codex image sources can be subscription, API, independent or hosted, with one default model and automatic migration of earlier settings

### Changed
- Usage reporting and error diagnostics now use independent consent channels, and the legacy single consent is not migrated automatically
- Diagnostics stay on the local machine by default, and anything sent has prompts, file content and credentials filtered out first
- The provider picker is generated and grouped by ModelRegistry
- Experimental features resolve from local configuration instead of sign-in or remote PostHog

### Fixed
- Fixed stale account usage after Profile switches, refreshes that did not update or provide feedback, and incorrect quota summary selection
- Fixed overlapping usage popovers, overflowing reset cards, and Context Window panels overlapping
- Fixed a subagent that reached its timeout or context pressure limit failing to settle, with its result truncated or lost
- Fixed context compaction retry recovery after an extension reload
- Fixed virtual scrolling jitter in long conversations during first positioning, streaming, upward browsing and resizing
- Fixed the Recent route and completion actions after closing a task
- Fixed MCP Marketplace refreshing repeatedly, losing search focus and unmounting on error
- Fixed the task rate chart's Total Tokens calculation, and gave TPM and RPM their own axes
- Fixed image generation failures or cancellations reading an already deleted temporary preview
- Foreground command output beyond the display limit now links to the complete log file in the chat and Activities
- Fixed overlapping or clipped tool paths, file names, line numbers and match counts in narrow windows
- Command prompts now match the shell the environment reports
- Fixed the error card still naming `.clineignore` when an ignore rule blocked access

## [0.9.2]

### Features
- Activities panel: Work / Activities tabs showing task execution, subagent metrics, tool timelines and retry progress
- Runtime diagnostics: optional local telemetry sampling and a one-click diagnostics bundle
- Image generation with `generate_image`, supporting OpenAI independent and hosted image sources
- OpenAI Codex Profile OAuth: a browser sign-in per Profile, with remaining quota shown in the usage bar
- Capability loaders: `load_skill`, `load_workflow` and `load_mcp` load skills, workflows and MCP tool metadata on demand
- `kill_command` terminates a running command
- Input queue: keep typing while a task runs, and messages queue and arrive at a safe boundary
- Terminal pool: warm terminals are ready so commands no longer wait for a cold start
- Command controls: a `workdirectory` argument, command timeouts and background handoff settings
- `.agentignore` permissions: separate grants for read, write, execute and list
- Capability scope chain: overrides at the global, workspace and task level
- Web tool mode per Profile: automatic, forced local, forced remote or off
- API Format selector when a model supports several protocols
- OpenAI Service Tier selection and task-level runtime control
- Task rate metrics and charts, prompt cache health, and mode and Profile switch dialogs
- LaTeX rendering and Mermaid export, structured API errors, and a configurable send shortcut

### Changed
- Subagent enhancements: background execution, timeout control, retrying recoverable failures, output budgets and batch request parsing
- `plan_mode_respond` is renamed to `make_plan` and `focus_chain_change` to `change_todo_list`
- Task history moves to SQLite storage and imports earlier data automatically
- Prompt architecture is modularized, with variants reduced to the standard and lite profiles
- Context compaction gains a pass budget and a retry replay policy
- Model discovery is unified in ModelRegistry, and the model picker becomes one searchable field
- Settings are no longer projected into VS Code global state
- Ignore rule handling is unified and workspace traversal is CPU-bounded
- Anthropic supports the long-context beta with automatic reasoning effort fallback

### Fixed
- Fixed task state and lifecycle defects across cancellation, resume, checkpoints and concurrent panels
- Fixed context compaction accounting, backpressure, retry replay and interrupted recovery
- Fixed Profile switch, admission and credential isolation across concurrent tasks
- Fixed tool result ordering, skipped results after a rejected approval, and native tool round restoration
- Fixed terminal output ordering, background handoff, stalled command recovery and Chinese encoding
- Fixed Webview virtual scrolling, streaming diff scrolling, button routing and mismatched interaction state
- Fixed MCP reconnect loops, descriptor watching and workspace descriptor loading

## [0.9.1]

### Features
- Task-level Profile model switching isolates API configuration per task and prevents cross-window contamination
- OpenAI Native and OpenAI Codex model data is updated with thinking and reasoning settings

### Changed
- The agent workflow directory moves to `.agents/workflows`
- Task UI state restoration is strengthened, with smoother message window scrolling and merging
- Prompt variants are simplified, removing duplicate files
- Provider configuration and token semantics are unified further

### Fixed
- Fixed multi-window task Profile isolation, context compaction boundaries and overflow state restoration
- Fixed approval and resume flows, including read and list approvals, rejected approvals and input forwarding
- Fixed a task occasionally failing to stop and the state flow that showed Start New Task incorrectly
- Fixed automatic retry cancellation, a missing Retry after retries ran out, and empty-response loops
- Fixed Apply Patch timestamp handling, short diff marker search and MCP base URL stability

## [0.9.0]

### Added
- Profile multi-configuration: manage several API key and endpoint profiles
- Multi-window and multi-instance support for unrelated conversations at the same time
- `find_references`, `rename`, `replace_text` and `qna_respond` tools
- UsageBar shows token consumption and cost live
- Prompt internationalization: every system prompt moves to i18n
- GLM native tool calling
- Automatic Cline to Dline migration on first start

### Changed
- Focus Chain enforces sequential execution and prevents skipping or backfilling
- Skills load the matching skill when a slash command is parsed
- Provider model configuration moves to an editable JSON file
- Task state machines are decoupled into a message channel and phase machines
- API keys move to dedicated secure storage, separate from Profile configuration
- Checkpoints are lighter, cutting the time the lock is held
- Incremental message delivery with a virtual scroll window, and faster startup

### Fixed
- Fixed the Webview gray screen where long conversations crashed to a blank page
- Fixed Chinese text corruption in Windows terminals by detecting the terminal encoding
- Fixed Diff tool false positives around delimiters, orphan markers and streaming
- Task restore is now stable

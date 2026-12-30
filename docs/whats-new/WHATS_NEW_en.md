[中文](WHATS_NEW.md) | English

# What's New

The What's New dialog in the Dline sidebar shows the newest release section in English or Chinese to match the interface language. The webview build reads both editions, so edits ship with the next build. Every change is listed in the [changelog](../changelog/CHANGELOG_en.md).

<!--
Format rules, enforced by webview-ui/vite-whats-new.ts at build time:
- Each production version starts with a bare "## X.Y.Z" heading, newest first. The first "##"
  heading is the release that ships, so do not put any other "##" heading above it. On dev it
  stays "## Unreleased" for dev and Insiders builds (pre-release and Insiders tags never rename
  it); only a production release on main freezes it to "## X.Y.Z" matching package.json.
- A release holds one flat "- " list. Indent a continuation line by at least two spaces.
- Inline syntax is limited to **bold**, `code`, and [text](https://...) links, without nesting.
- Every production version bump adds a section here. WHATS_NEW.md must carry the same version with the same
  number of items. Unit tests enforce both.
-->

## Unreleased

- **Independent tasks**: choose a Profile, model, effort or budget, and service tier on approval without changing the parent task.
- **Unified capability settings**: Capability Configuration groups Web Tools and each Profile’s image settings.
- **Model and preview fixes**: switching models keeps settings; previews scroll inside and the Profile image switch is fixed.
- **xAI provider upgrade**: updated Grok models, remote discovery, Responses API, context window, and thinking controls.
- **Grok Subscription**: sign in with xAI OAuth to run Grok models and view plan, weekly/monthly quotas, and balance.

## 0.18.1

- **Independent tasks**: choose a Profile, model, effort or budget, and service tier on approval without changing the parent task.
- **Unified capability settings**: Capability Configuration groups Web Tools and each Profile’s image settings.
- **Model and preview fixes**: switching models keeps settings; previews scroll inside and the Profile image switch is fixed.
- **xAI provider upgrade**: updated Grok models, remote discovery, Responses API, context window, and thinking controls.
- **Grok Subscription**: sign in with xAI OAuth to run Grok models and view plan, weekly/monthly quotas, and balance.

## 0.16.0

- **Pick a workspace and model per task**: choose a workspace folder or a Plan or Act model in the composer.
- **Handle approvals from notifications**: answer short approvals and questions in system notifications.
- **Manage files with approval**: create and move files and send deletions to the trash.
- **Refreshed interface**: chat and settings share one layout with consistent cards and buttons.
- **See checklist time**: total and per-item time is visible and pauses while waiting for a reply.

## 0.15.0

- **Wait less across tasks**: send messages, switch Profiles, and reopen long chats faster while other tasks run.
- **Keep terminals separate**: VS Code reuses a terminal only within a task, so other tasks don’t inherit its shell or output.
- **Act on notifications**: handle approvals and answer follow-ups for local and remote tasks in your current Dline view.
- **Dictate a draft** with a Profile that supports transcription, then review or edit the text before sending.
- **Preview media and prototypes**: see images and videos in chat or review HTML revisions in VS Code.

## 0.14.5

- **Run Antigravity** with your local `agy` sign-in and let subagents delegate tools under Dline’s approval settings.
- **Check your quota** for the active Profile in the recent tasks view or a narrow sidebar.
- **Recover from repetition** automatically when a reply or reasoning stream gets stuck repeating itself.
- **Read compaction summaries** as scrollable Markdown with task progress listed separately.
- **Resume when ready** after a manual checkpoint restore by selecting Resume to send the next request.

## 0.14.4

- **GPT-6.2 prompt caching**: OpenAI and ChatGPT Subscription move GPT-6.2 system prompts into cached Responses input.
- **WebSocket transport toggle**: OpenAI and ChatGPT Subscription add "Use WebSocket transport" with automatic fallback.
- **GLM text tool calls**: Z.ai GLM models execute tool calls written as markup in reply text instead of printing them.
- **Queue input while busy**: Queue and steer inputs reliably across work, compaction, and mode switches.
- **Long-task stability**: Fix long-task resume timeouts, OOM crashes, token undercounting, and API Rate History stalls.

## 0.14.3

- **Scroll to reveal**: Scrolling reveals chat navigation and trajectory; hover previews and keyboard controls stay unchanged.

## 0.14.2

- **New OpenAI models**: Select GPT-6.2 Astra, GPT-6.2 Sol, or GPT-6.1 Terra in an OpenAI or ChatGPT subscription Profile.
- **Reasoning controls**: Choose a compatible effort level even when an OpenAI-compatible endpoint doesn't list its levels.
- **Manual Anthropic thinking**: Choose Effort or Budget when the model has no declared or inherited thinking mode.
- **Subagent capability counts**: See how many capabilities are active out of the total, with inactive selections marked in red.
- **Clearer failure counts**: Activity summaries show failures beside the total for each category.

## 0.14.1

- **English/Chinese UI**: follow VS Code or switch manually; model replies can follow your language automatically.
- **Subagent controls**: enable Auto Compact and select each named agent's Rules, Skills, Workflows and MCP independently.
- **DeepSeek daily rates**: peak first, with merged headings and timeline colors; weekends and holidays stay off-peak.
- **Chat navigation**: hover or focus to use controls; they remain for 1s after leaving, without overlap in short windows.
- **Stable coexistence**: separate UI and commands; existing shortcuts and shared configuration/task files remain.

## 0.14.0

- **English/Chinese UI**: follow VS Code or switch manually; model replies can follow your language automatically.
- **Subagent Auto Compact**: with Auto Compact on, subagents summarize context in memory and keep working.
- **Independent subagents**: choose named agents' Rules, Skills, Workflows and MCP separately; approvals stay unchanged.
- **DeepSeek daily rates**: peak first, then off-peak, with merged time headings; weekends and holidays stay off-peak.
- **Chat navigation**: hover or focus to use the trajectory and scroll buttons, without overlap in short windows.

## 0.13.2

- **English/Chinese UI**: follow VS Code or switch manually; model replies can follow your language automatically.
- **Marketplace images**: direct links for extension icons and demo GIFs reduce loading failures.

## 0.13.1

- **Subagent Auto Compact**: with Auto Compact on, subagents summarize context in memory and keep working.
- **Independent subagents**: choose each named agent's Rules, Skills, Workflows and MCP separately; approvals still apply.
- **DeepSeek daily pricing**: Beijing-time weekends and holidays show all-day off-peak rates; weekdays show peak windows.
- **OpenCode in 0.13**: use paid text models in one Profile with metered billing or Go plans.
- **Reliable saves in 0.13**: Done only closes settings; failed Profile saves show an error and reload saved values.

## 0.13.0

- **OpenCode provider**: one Profile covers its paid text models on a pay-as-you-go balance or a Go, Go Plus, or Go Teams subscription, and each model can be reached over OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages.
- **Easier Thinking reading**: basic Markdown layout, follow the newest line while content streams, pause following when you scroll up and resume at the bottom, and no more image loading or file opening from clicking the text.
- **More reliable settings and Profile saves**: Done only closes the page without waiting or saving again, and a failed Profile save shows an error and reloads the saved values without removing the editor.

## 0.12.2

- **Composer button interaction**: send, restore, queue, and cancel share a single button that queues the draft while a task runs and turns into cancel after a three-second hover on the queue state.
- **More reliable interruption and recovery**: a task that was interrupted, lost its window, or was reopened from history resumes with the result you expect instead of a scrambled or repeated state.
- **OpenCode provider**: one Profile covers all of its paid text models on a pay-as-you-go balance or a Go, Go Plus, or Go Teams subscription, and each model can be reached over OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages, with your plan deciding the prices and available models.

## 0.11.2

- **Conversation trajectory rail**: while the chat scrolls, a column of short bars on the right marks each user turn; hover one to preview the turn and click it to jump there, even outside the loaded range.
- **Manual compaction anywhere**: `/compact` shows one card per compaction and works while a task runs or a dialog waits, without sending an empty message.
- **More reliable interruption and recovery**: a task that was interrupted, lost its window, or was reopened from history resumes with the result you expect instead of a scrambled or repeated state.

## 0.11.1

- **More reliable interruption and recovery**: a task that was interrupted, lost its window, or was reopened from history resumes with the result you expect instead of a scrambled or repeated state.
- **More accurate input**: mentions, slash commands, pastes and drops are handled by source, and a file the model cannot read is still passed through unchanged.
- **Longer tasks stay responsive**: operations and refreshes no longer slow down as a task grows.
- **MCP tools on demand**: the "Load MCP Tools on Demand" setting (on by default) stops sending every MCP tool definition with each request; the model picks a tool from a prompt catalog and calls `load_mcp` for its parameter schema.
- **Composer button interaction**: send, restore, queue, and cancel share a single button that queues the draft while a task runs and turns into cancel after a three-second hover on the queue state.

## 0.11.0

- **More reliable interruption and recovery**: a task that was interrupted, lost its window, or was reopened from history resumes with the result you expect instead of a scrambled or repeated state.
- **More accurate input**: mentions, slash commands, pastes and drops are handled by source, and a file the model cannot read is still passed through unchanged.
- **Attachments stay available**: images and files are saved with the task, so they still open after you switch or reopen it instead of being scattered through message text.
- **Longer tasks stay responsive**: operations and refreshes no longer slow down as a task grows.
- **MCP tools on demand**: a new "Load MCP Tools on Demand" setting (on by default) stops sending every MCP tool definition with each request; the model picks a tool from a prompt catalog and calls `load_mcp` for its parameter schema.
- **Composer button interaction**: send, restore, queue, and cancel are merged into a single button that queues the draft while a task runs and turns into cancel after a three-second hover on the queue state.

## 0.10.0

- **Parallel tool calls**: calls in one turn that need no manual approval can run concurrently, with a configurable
  maximum.
- **Larger subagent batches**: `use_subagents` runs up to 32 subagents per call, each with its own agent, Profile, and
  timeout.
- **Claude Code and Anthropic**: OAuth sign-in, hosted Web Search and Web Fetch, and Claude Opus 5.5 as the default
  model.
- **Richer attachments**: PDFs are sent whole as native documents, and any text file can be pasted or dropped into the
  input box.
- **Reliability**: faster history reopen, sturdier compaction, and a TPM rate that counts only output tokens.

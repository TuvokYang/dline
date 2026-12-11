# Functional E2E

This directory contains stable, focused VS Code E2E regressions grouped by owning domain:

- `api/`: providers, request/response contracts, caching, diagnostics, fixture isolation, and profile preprocessing.
- `capabilities/`: MCP, server tools, Rules, Workflows, Skills, and capability toggles.
- `chat/`: composer behavior, message windows, rendering, panels, commands, completions, and tool presentation.
- `context/`: context accounting, compaction, condense, focus-chain history, mode changes, and recovery.
- `profiles/`: model configuration, profile catalogs and switching, persistence, environment management, and Settings UI.
- `tasks/`: lifecycle, history, interactions, checkpoints, tools, subagents, approvals, Away Mode, and recovery controls.
- `performance/`: latency, concurrency, resource growth, and bounded runtime behavior (no checked-in test yet).

Tests should assert user-visible controls, settings effects, input/output behavior, and only the minimum provider contract required by the scenario. Daily end-to-end user journeys belong in `../work/`; development-only fault injection and forensic diagnostics belong in `../dev/`.

Use `folderE2e` for compatible cases and keep separate Playwright tests for independent behavior. Each active directory describes its shared cases and dedicated launch exceptions in its README. See the [E2E authoring guide](../README.md#writing-tests) for fixture selection and cleanup.

Run one worker per directory. For local parallel timing, prepare one build and run `node scripts/time-functional-e2e.mjs` from the checkout. It uses a shared `dist/` lock, unique run IDs, and up to four directory processes. Pass directory names or paths such as `chat/chat-input-queue.test.ts` to measure a subset. The parent summary in `tmp/test-result/` measures wall time from dispatch to the last child process closing. It does not sum folder or test durations or impose a time limit.

Each Functional run writes `functional-timing.json` alongside its artifacts. It records test start, body, teardown, and each Electron launch, first window, first sidebar and composer readiness when observed, close request, and process exit. Shared checkouts point to the same host; a real restart creates a new host record. Body time includes inline host work and waits. `observedWaitMs` counts the union of Playwright assertions and explicit waits within the body, excluding overlapping host startup and shutdown. It does not estimate how much action time was spent auto-waiting. For a custom wait Playwright cannot identify, use a `test.step` with a `Wait: ` prefix around the existing wait. When overriding the reporter list, include `./src/test/e2e/utils/functional-timing-reporter.ts` to retain this report.

Functional business response waits default to 10 seconds and a timeout fails the case without an automatic retry. Use the project's default for assertions, polling, and actions after startup. VS Code launch, the first Dline sidebar attachment in a new window, and real restart readiness use their own bounded fixture waits. They still count toward batch wall time. Reopening the sidebar in a window that already attached it does not reset the startup allowance. Use an explicit step-level exception only when the behavior inherently takes longer, and document why beside the wait. The business limit is not a whole-test or command-runtime limit and does not shorten a negative observation window.

Production-tag Main Tests runs six directories for each of the two publisher-specific VSIX packages: 12 Ubuntu jobs after both packages pass Work E2E. Dedicated source-launch cases in `profiles` and `tasks` still use the checkout. The Work daily matrix has four macOS jobs, one per daily project; each runs both eligible packages separately on the same runner. The E2E matrices within a workflow run never exceed 16 concurrent jobs. Dev runs Work E2E without the Functional matrix.

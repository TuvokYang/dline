---
name: use-e2e
description: Use when running or diagnosing Dline Playwright E2E tests, especially VS Code UI failures, timeouts, screenshots, missing profiles, mock queue exhaustion, flaky parallel tasks, or artifacts under tmp/test-result.
---

# Use E2E

## Overview

Dline E2E tests use Playwright to launch a real VS Code instance, load the extension, and verify observable behavior through a mock API. E2E tests are appropriate for Webview and host-bridge integration, Task lifecycle, tool calls, persisted configuration, screenshot layouts, and cross-process state. Prefer Webview/Vitest or backend tests for pure React rendering or backend-only logic.

## When to Use

Use this skill when:

- You need to verify real VS Code, Webview, Electron, or extension-host interaction.
- Vitest passes, but a real Task, API request, tool result, or layout is still incorrect.
- You need to reproduce `API Request Failed`, profile-unavailable errors, mock queue exhaustion, VS Code startup failures, or test timeouts.
- You need to inspect screenshots, Dline Output logs, VS Code logs, or Task state.
- Parallel E2E processes cause missing profiles, state leakage, port conflicts, or overwritten artifacts.

Do not launch full VS Code merely to verify a pure function, one React class name, or one RPC handler. Choose the smallest useful test layer first.

## Core Commands

Run commands from the repository root and collect them until the process exits.

| Purpose | Command |
| --- | --- |
| Run all Work tests locally in source mode, including browser preparation and build | `npm run test:e2e:work` |
| Download the pinned VS Code and Playwright Chromium once | `npm run e2e:prepare` |
| Run only the work smoke | `npm run e2e:smoke` |
| Run one daily workflow with its smoke dependency | `npm run e2e:work -- --project "work chat tools"` |
| Run one functional file | `npm run e2e:functional -- src/test/e2e/functional/<domain>/<file>.test.ts --project "functional e2e tests" --workers=1 --retries=0` |
| Run one development diagnostic | `npm run e2e:dev -- src/test/e2e/dev/bug-<behavior>.test.ts --project "development e2e tests" --workers=1 --retries=0` |
| Run the explicit packaged pressure tier | `npm run test:e2e:pressure` |
| Run one demo/capture file | `npm run e2e:demo -- src/test/e2e/demo/<file>.demo.ts` |
| Inspect who currently owns `dist/` | `npm run e2e:lock:status` |
| List a tier without launching VS Code | `npx playwright test -c <playwright-tier-config> <path> --list` |

Pass Playwright arguments only to the single-command `e2e:*` scripts (`e2e:smoke`, `e2e:work`, `e2e:functional`, `e2e:dev`, `e2e:demo`, `e2e:pressure`). `test:e2e:work` and `test:e2e:functional` are chained scripts (`npm run e2e:prepare && npm run e2e:<tier>`): arguments after `--` are appended to the inner `npm run` and parsed by npm itself, so `--project`, `--workers`, and `--retries` never reach Playwright. Run `npm run e2e:prepare` once, then use the `e2e:*` form for focused runs.

Each `e2e:*` script except `e2e:pressure` has a `pree2e:<tier>` hook that rebuilds the source-mode bundle under the exclusive `dist/` lock before Playwright starts.

### Source mode versus packaged mode

The extension source a tier loads is decided by `PACKAGED_E2E_LIFECYCLES` in `src/test/e2e/utils/vscode-launch-isolation.ts`, not by the script name:

- **Packaged mode** (`test:e2e`, `test:e2e:optimal`, `test:e2e:pressure`): builds `dist/e2e.vsix` and installs it per worker slot. `vsce package` runs `vscode:prepublish`, so `dist/extension.js` becomes a production bundle.
- **Source mode** (`e2e:*`, `test:e2e:work`, `test:e2e:functional`): the `pree2e` hook builds generated code, the Webview, and a dev bundle, then VS Code loads the checkout through `--extensionDevelopmentPath`. `e2e:pressure` has no pre-hook and reuses whatever `dist/` already contains.

`test:e2e:work` and `test:e2e:functional` are source mode with the VS Code and Playwright download step added; they deliberately do not package a VSIX their fixture would never install. Set `DLINE_E2E_INSTALL_VSIX=1` to force packaged mode when a current `dist/e2e.vsix` already exists.

CI tests the packaged VSIX, not the dev bundle. To reproduce the CI work gate locally:

```powershell
npm run test:e2e:build; npm run e2e:prepare
$env:DLINE_E2E_INSTALL_VSIX = "1"; node scripts/with-dist-lock.mjs --shared -- npx playwright test -c playwright.work.config.ts
```

Raw `npx playwright test` intentionally skips npm lifecycle hooks and the `dist/` lock; use it only when the artifact is already current.

Start with one test file, one project, or one test name. Broaden only when the change crosses multiple stable contracts. Do not use `--debug`, `--headed`, retries, or a longer timeout as a substitute for one-shot evidence.

### The dist/ build lock

Every E2E resource is run-scoped through `DLINE_E2E_RUN_ID` except `dist/`, which has a fixed path. `scripts/with-dist-lock.mjs` therefore guards it with a reader/writer lock under `dist/.e2e-lock/`: builds take the exclusive side and Playwright runs take the shared side.

This means:

- One build at a time. A second build is refused while a build or any test run owns `dist/`.
- Several test runs may share one prepared build concurrently.
- A build is refused while test runs are still reading, because rebuilding would swap the bundle underneath them.

To run tiers concurrently, build once and then start read-only runs that take only the shared side of the lock. Do not start the concurrent runs through `npm run e2e:*`: their `pree2e:*` hooks request the exclusive build lock and are refused while another run reads `dist/`.

```powershell
npm run pree2e                  # source-mode bundle; use `npm run test:e2e:build` only for packaged tiers
$env:DLINE_E2E_RUN_ID = "concurrent-a"; node scripts/with-dist-lock.mjs --shared -- npx playwright test -c playwright.work.config.ts
```

When a command is refused, the error names the holding PID, run ID, and command. Run `npm run e2e:lock:status` to inspect holders; entries left by a crashed run are pruned automatically on the next attempt, so never delete `dist/.e2e-lock/` while another run is active.

Keep `demo/`, `fixtures/`, and `utils/` in their existing roles. Work journeys must not duplicate functional implementation geometry or state matrices. Preserve failed artifacts and diagnose the first unmet boundary before increasing timeouts or broadening scope.

## Test Domains

- **Work gate**: `playwright.work.config.ts` and `src/test/e2e/work/`. It contains one 120-second smoke and four 600-second single-file, single-top-level-test daily workflows. This is the required CI and release E2E surface.
- **Functional regressions**: `playwright.functional.config.ts` and `src/test/e2e/functional/`. Run affected files or names during implementation. The config fixes `workers: 1` and `fullyParallel: false`; do not increase workers to parallelize it. Run separate directories as independent processes with unique run IDs and a shared prepared `dist/` lock. Production-tag Main Tests (`.github/workflows/test-main.yml`) runs one Ubuntu job per directory and registry publisher after Work succeeds for both packages. `release.yml` consumes evidence, not tests. Full local functional runs are for explicit requests.
- **Development diagnostics**: `playwright.dev.config.ts` and `src/test/e2e/dev/`. Use readable `bug-`, `feature-`, or `issue-<number>-` names for fault injection, forensic capture, and precise reproduction. Dev uses one worker, no retries, retained failure traces, and never enters required CI.
- **Pressure**: `playwright.pressure.config.ts` is the explicit load/soak tier, not routine completion evidence.
- **Default compatibility collection**: `playwright.config.ts` collects ordinary work and functional tests while excluding dev. Do not run it as the normal required gate.
- **Demo/capture E2E**: `playwright.demo.config.ts` and `src/test/e2e/demo/**/*.demo.ts` are for deterministic media or scenario capture, not regression evidence.
- **Storybook Playwright**: `playwright.storybook.config.ts` runs `tests/storybook/` specs against a Storybook server it starts itself. There is no npm script; run `npx playwright test -c playwright.storybook.config.ts`.
- **Storybook**: stories live under `webview-ui/src/**/*.stories.tsx`. Use `npm run storybook` for interactive inspection or `npm --prefix webview-ui run build-storybook` for a bounded static build.

## Pre-Run Checks

1. Read `package.json`, the selected tier config, and `src/test/e2e/work/manifest.ts` when work projects are involved. Do not infer commands, lifecycle hooks, project names, or timeouts.
2. Choose work, functional, dev, pressure, demo, or Storybook based on the behavior being proved. Do not report one tier as coverage for another.
3. Set a unique run ID for every Playwright process:

```powershell
$env:DLINE_E2E_RUN_ID = "func-checkpoint-" + [DateTime]::UtcNow.ToString("MMddHHmmss")
npm run e2e:functional -- src/test/e2e/functional/tasks/checkpoint-after-compaction.test.ts --project "functional e2e tests" --workers=1 --retries=0
```

`DLINE_E2E_RUN_ID` may contain only letters, numbers, dots, underscores, and hyphens. If it is not set, the fixture creates a process-unique ID.

4. Do not manually delete the entire `tmp/test-result` directory or temporary directories owned by another run. Global setup cleans only its own run namespace; deleting external directories can cause trace `ENOENT` errors or remove another Task's profile.
5. Required Work E2E (`.github/workflows/e2e.yml`) runs a Linux smoke for each caller-supplied VSIX, then four daily projects on each of Linux, macOS, and Windows. The two packages share each daily runner's preparation, not execution state or artifact identity. See the [Functional README](../../../src/test/e2e/functional/README.md) for the production matrix. For local timing, report command wall time by directory and for the whole batch, with build and browser preparation measured separately. Do not turn a timing reference into a timeout or pass/fail check.

## Artifact Locations and Isolation

Playwright artifacts are stored at:

```text
tmp/test-result/<run-id>/
├── <test-result-directory>/
│   ├── trace.zip              (dev tier, or runs with --trace=on)
│   ├── test-failed-1.png
│   ├── vscode-failure.png
│   ├── dline-output.log
│   ├── vscode-logs/
│   └── dline-task-state/
└── .last-run.json
```

Dline runtime data uses a finer isolation hierarchy:

```text
System temp/.dline-e2e/<run-id>/worker-<index>/test-<test-id>-retry-<n>/...
System temp/dline-e2e/<run-id>/worker-<index>/test-<test-id>-retry-<n>/...
```

- **Run ID** isolates separate Playwright processes.
- **Worker index** isolates workers within one run.
- **Test ID + retry** isolates each Task test and retry.
- The mock server uses a dynamic loopback port; each test calls `resetOpenAiMock()` to clear response queues and consumptions.
- Do not assume identical test titles share an artifact directory; recording paths must include test identity and retry.

`dist/` is shared across tiers under the build lock. The Web Fetch fixture also shares a pinned Chromium seed in `tmp/e2e-puppeteer-cache/`, separate from the Playwright Chromium installed by `e2e:prepare`. A ready seed is reused within the checkout across runs, and each test gets its own browser directory. A cold Playwright run attempts the Web Fetch download once even if it fails or changes workers; start a fresh run to retry after diagnosing the failure. Keep the ready seed when cleaning test artifacts.

If two independent E2E processes still interfere while both start at `worker-0`, first check whether `DLINE_E2E_RUN_ID` was reused and whether code is cleaning a fixed root outside the current run namespace. If the symptom instead looks like the wrong extension build - a production bundle in a dev run, an assertion failing against code that is not in the checkout - check `npm run e2e:lock:status` and whether a concurrent build rewrote `dist/`.

## Writing E2E Tests

### Use the Project Fixture

For compatible Functional tests, import `folderE2e` from `@e2e/utils/folder-host` and consume `{ folderHost, server }`. Get `sidebar`, `page`, and persisted paths from `folderHost`, not the base test's per-test directories. The fixture signs in on launch and restores the open-task and model baseline before reuse. Each case owns its settings and workspace side effects, mock responses, and observable assertions. Use `folderHost.expectNoNewDlineErrors()` so unrelated output from previous cases does not fail the current one.

Choose the launch boundary before writing the test:

| Scenario | Fixture and action |
| --- | --- |
| Chat, tool, or settings behavior with compatible launch options | `folderE2e`. Keep independently meaningful cases independently runnable; group dependent actions with named steps inside a case. |
| Recovery after restarting the same profile and workspace | `folderHost.restart()` for a compatible host. Read `folderHost.sidebar` again after the process starts. |
| First-launch migration, different startup options, fresh profile, or multi-instance coverage | Dedicated `e2e` launch with the required isolation options. Record the case and reason in the domain README. For a manually launched host, use `closeElectronHost(app)` in `finally`. |
| Persisted-data fixture after Close Task | Wait for `waitForTaskRelease(dlineDocsDir, taskId)` before reading the durable baseline or rewriting rows. Reopen through the UI and keep storage errors visible. |

The base Playwright `test` is suitable for fixture checks that never launch VS Code. Follow the Functional E2E sessions section of `engineering-guide` and use an existing case in the [owning Functional directory](../../../src/test/e2e/functional/README.md) as an example.

### Interaction and Waiting

- Use real clicks, keys, and input. Scope `getByRole` with an accessible name or `getByLabel` to the relevant sidebar, dialog, or row. Use a stable `getByTestId` when there is no unique semantic locator. Avoid selectors anchored on an unrelated component's class, DOM ancestry, row number, or incidental text.
- Wait for the state the next action actually needs. For a dropdown, open the owning control and wait for the intended option to be visible before clicking; an option present in the DOM may still be hidden. Then verify the selection and the user-visible result. Do not use forced clicks or direct DOM event dispatch to work around a missing interaction.
- Synchronize asynchronous work with observable results: an enabled composer, visible completion text, the expected request count, or the relevant durable state.
- Functional gives a business response 10 seconds by default and does not retry a failed case. New-host launch and initial extension/Webview readiness, including after a real restart, are fixture startup with separate bounded waits; they still count toward batch wall time. Reopening a ready window's sidebar is not startup. Use an explicit, documented step-level exception only for behavior that must take longer; investigate a slow response instead of extending the wait. Do not shorten negative observation windows or treat the response budget as a whole-test timing limit.
- Do not use a short fixed `waitForTimeout` to prove that business behavior completed. If startup or streaming stabilization truly requires a delay, explain why and use `expect.poll` or a state assertion.
- Verify real inputs, outputs, tool results, and request contracts rather than only checking that a mock function was called.
- Assert only stable, product-relevant layout properties such as `max-height: 80vh`, `overflow-y`, and `scrollHeight > clientHeight`.

### Mock Response Queues

Reset the queue at the start of each test and enqueue only the responses that test needs. `enqueueOpenAiResponses` targets the OpenAI-compatible chat endpoint; use `server.enqueueResponses("<target>", ...)` for other protocols such as `openai-compatible-responses`, `anthropic-messages`, or `deepseek-chat`, and `server.getRequestCount("<target>")` to assert request counts:

```typescript
server.resetOpenAiMock()
server.enqueueOpenAiResponses(
	{ type: "tool", id: "call_read", name: "read_file", arguments: { path: "README.md" } },
	{
		type: "tool",
		id: "call_done",
		name: "attempt_completion",
		arguments: { result: "E2E_DONE" },
		expectedToolResults: [{ callId: "call_read", contentIncludes: "# Test Workspace" }],
	},
)
```

After the test, inspect `server.getMockConsumptions(...)`:

- `responseType` and `toolName` appear in the expected order.
- `contractError` is undefined.
- `requestToolResults` contains the real tool result.
- Do not use an oversized shared queue that lets neighboring Tasks pass by coincidence.

## Failure-Diagnosis Order

When a test fails, do not immediately change production code. Preserve the failed run's `DLINE_E2E_RUN_ID` and full command, then inspect evidence in this order:

1. **The first Playwright assertion or timeout boundary**
   - Distinguish startup, fixture, UI locator, API-contract, and business-assertion failures. On a reused host, check whether the prior case released its task and pending requests, left the right view and focus, and restored settings or geometry it changed. Compare the first failing action on a fresh host and a reused one when needed to isolate the handoff. A selector timing out is not by itself evidence that a restart is required.
   - Tell a Functional response timeout (up to 10 seconds) from a whole-test timeout. The default and Functional case budgets are 60 seconds on CI or Windows and 20 seconds elsewhere unless a case specifies its own overall budget; work smoke is 120 seconds, daily workflows 600 seconds, and dev 15 minutes.
2. **Screenshots**
   - Inspect `tmp/test-result/<run-id>/<test-result-directory>/test-failed-1.png`.
   - For a real VS Code page failure, also inspect `vscode-failure.png`.
   - Use screenshots to determine whether the page is stuck on Welcome, profile unavailable, API Request Failed, approval, a blank Webview, or another error state. Do not infer the UI state from the exception text alone.
3. **Dline output log**
   - Inspect `dline-output.log`, captured automatically by the `userDataDir` fixture on failure.
   - Search for `[error]`, `uncaught`, `unhandled`, `TypeError`, `ReferenceError`, `invalid_runtime_event`, profile rebuild, API request, and mock queue messages.
   - Use `E2ETestHelper.expectNoUnexpectedDlineErrors` as an aid, but do not blanket-suppress diagnostics that have not been understood.
4. **VS Code logs**
   - Inspect the newest files under `vscode-logs/` to determine whether the extension host, Webview, Electron, or CDP exited early.
   - If the page closed, a screenshot may not exist; logs and the Playwright trace become the primary evidence.
5. **Task state**
   - Inspect `dline-task-state/` to determine whether the Task was created, the profile was written, an interaction or operation is stuck, or data was written to the wrong directory.
6. **Mock consumption and request body**
   - Inspect the first `contractError`, request count, provider/protocol/path, tool results, and response order in `getMockConsumptions()`.
   - For `Profile not found`, provider unavailable, or queue exhaustion, investigate fixture and directory isolation before attributing the failure to UI business logic.
7. **Trace**
   - For a complete action timeline, run with `--trace=on` and inspect actions, DOM snapshots, network, and console in the Playwright trace viewer.
   - Reusing a `DLINE_E2E_RUN_ID` reuses `tmp/test-result/<run-id>/`; use a fresh run ID when earlier artifacts or traces must survive.

### Symptom-to-Evidence Map

| Symptom | First evidence to inspect |
| --- | --- |
| `Profile ... not found` / provider unavailable | Run ID, Dline profile file, Task state, and setup/teardown directory cleanup |
| `e2e_mock_queue_exhausted` | Mock consumption order, response count, and unexpected retry requests |
| `e2e_tool_result_contract_failed` | Previous tool result, call ID, request body, and `expectedToolResults` |
| `API Request Failed` | Screenshot, Dline log, provider/protocol/path, and response status |
| Blank page or sidebar frame unavailable | `vscode-failure.png`, VS Code logs, console/pageerror, and Webview-frame initialization |
| `ENOENT .playwright-artifacts/*.zip` | Whether another process reused the same run ID or removed the current run's output root |
| Tasks interfere with each other | `DLINE_E2E_RUN_ID`, worker/test/retry directories, dynamic ports, and mock queue reset |
| Timeout at the tier limit | The first unmet wait boundary; do not increase the timeout first |

## Minimal Reproduction After a Failure

1. Preserve the failed run's artifacts; do not clean the directory.
2. Rerun one test under a fresh `DLINE_E2E_RUN_ID` so the failed run's artifacts remain available for comparison.
3. Use `--workers=1 --retries=0` to remove parallel and retry noise, but do not treat this as the final isolation fix.
4. If one worker passes while parallel execution fails, run the isolation-contract test and inspect directory naming instead of changing business logic.
5. After a fix, rerun the original failing test first, then adjacent protocol/fixture tests, and only then consider a broader regression run.

## Completion Criteria

Before declaring an E2E change complete, record:

- The exact command, files, and test counts that ran.
- The first meaningful assertion or log evidence from the failure or success.
- Whether failure screenshots, Dline logs, VS Code logs, and Task state were available.
- Whether parallel isolation, mock queues, and retry behavior were verified.
- Which Electron E2E, build, or type checks were not run, with the reason.

Do not report “Playwright listed the tests” as “the feature passed”; `--list` proves only that the configuration parses, not that VS Code behavior works.

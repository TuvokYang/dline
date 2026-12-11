# E2E Tests

This directory contains Playwright end-to-end tests that exercise Dline inside a real VS Code Electron host.

## Test Tiers

Regular product tests do not live at the `src/test/e2e/` root. Place each scenario in the tier that owns its purpose:

- **`work/`** - A bounded smoke test and continuous daily user journeys. `playwright.work.config.ts` caps smoke at 2 minutes and each daily journey at 10 minutes.
- **`functional/`** - Stable, focused black-box regressions for one feature or contract. These tests should prefer visible controls, settings, inputs, outputs, and the minimum required Mock Provider contract.
- **`dev/`** - Development-only diagnosis, fault injection, and precise regression capture. Use `bug-<behavior>.test.ts`, `feature-<behavior>.test.ts`, or `issue-<number>-<behavior>.test.ts`.
- **`demo/`** - Marketplace recording scenarios, isolated from normal product gates.
- **`fixtures/`** - Synthetic workspaces and Mock Provider fixtures.
- **`utils/`** - Shared setup, worker/test isolation, VS Code launch, and UI helpers.

Use the `@e2e/*` TypeScript alias for imports from `utils/` and `fixtures/`. Product-source imports should use the existing `@core/*`, `@shared/*`, and other project aliases instead of directory-depth-relative paths.

## Running Tests

The tier scripts build the extension and Webview through their `pre*` hooks before Playwright starts:

```bash
npm run e2e:smoke
npm run e2e:work
npm run e2e:functional -- functional/api/runtime-telemetry.test.ts
npm run e2e:dev -- dev/bug-<behavior>.test.ts
```

The `test:e2e:*` variants add the VS Code and Playwright download step. `test:e2e:work` and `test:e2e:functional` still run in source mode; only `test:e2e`, `test:e2e:optimal`, and `test:e2e:pressure` install `dist/e2e.vsix`:

```bash
npm run test:e2e:work
npm run e2e:prepare
npm run e2e:functional -- functional/profiles/settings-api-profiles.test.ts
```

For focused debugging, keep the tier configuration and append Playwright options:

```bash
npm run e2e:dev -- dev/bug-<behavior>.test.ts --debug
npm run e2e:functional -- functional/tasks/task-tools.test.ts --headed
npm run e2e:functional -- --grep "Chat"
```

Do not use the broad legacy runner for routine development when a work or focused functional command proves the changed behavior.

### Extension Source Per Tier

Which extension a tier loads is decided by `PACKAGED_E2E_LIFECYCLES` in `utils/vscode-launch-isolation.ts`:

| Mode | Scripts | Extension source |
| --- | --- | --- |
| Source | `e2e:*`, `test:e2e:work`, `test:e2e:functional` | The checkout, via `--extensionDevelopmentPath`, using the dev bundle built by `pree2e` |
| Packaged | `test:e2e`, `test:e2e:optimal`, `test:e2e:pressure` | `dist/e2e.vsix`, installed once per worker slot |

`vsce package` runs `vscode:prepublish`, so a packaged run replaces `dist/extension.js` with a production bundle. Set `DLINE_E2E_INSTALL_VSIX=1` to force packaged mode when a current VSIX already exists.

### Running Tiers Concurrently

Run IDs isolate artifacts, extension directories, and Dline state, but `dist/` is a fixed path shared by every tier. `scripts/with-dist-lock.mjs` guards it with a reader/writer lock under `dist/.e2e-lock/`: builds take the exclusive side, Playwright runs take the shared side.

Build once with `npm run pree2e`, then start each Functional directory from a separate shell. For example, in Bash:

```bash
# Shell 1
DLINE_E2E_RUN_ID=func-api node scripts/with-dist-lock.mjs --shared -- npx playwright test -c playwright.functional.config.ts functional/api/
# Shell 2
DLINE_E2E_RUN_ID=func-chat node scripts/with-dist-lock.mjs --shared -- npx playwright test -c playwright.functional.config.ts functional/chat/
```

Use new run IDs on subsequent runs to retain previous artifacts. Check both exit codes independently.

A refused command names the holding PID, run ID, and command. Inspect holders with `npm run e2e:lock:status`. Entries from a crashed run are pruned automatically on the next attempt, so do not delete `dist/.e2e-lock/` while another run is active.

## Demo Recordings

Marketplace demo assets use a separate Playwright configuration and are never included in the default E2E suite or CI jobs.
They reuse the mock API server and worker-isolated temporary Dline state, so they must not read local credentials, task history,
or a developer's real workspace.

Build and run one or more demo scenarios:

```bash
npm run e2e:demo -- smoke
npm run e2e:demo -- --grep "R1|R2"
```

Convert registered WebM recordings to GIF assets:

```bash
npm run demo:media -- --id r1-hero
npm run demo:media -- --id smoke --out-dir tmp/demo-media
npm run demo:media -- --id docs-mode-switch --out-dir assets/docs/ui
```

Documentation GIFs (`docs-*`) belong in `assets/docs/ui`, which the docs site imports as `@docs-assets/ui/*`; stills from
`captureDocScreenshot` are written there directly.

Set `DLINE_DEMO_FFMPEG` when the Playwright-managed ffmpeg executable is stored in a non-standard location. Generated marketplace
GIFs must be at most 20 seconds and 3 MB; PNG screenshots must be 1200 px wide and at most 500 KB. Before accepting an asset,
verify that the frame contains no real API key, username, or personal absolute path.

## Writing Tests

### Functional Test Structure

Use `folderE2e` from `@e2e/utils/folder-host` for cases that can share the directory's VS Code launch. See [the runtime telemetry test](functional/api/runtime-telemetry.test.ts) for a complete example. Use the `folderHost` paths when inspecting persisted state, and `folderHost.expectNoNewDlineErrors()` for output checks. The fixture closes any leftover task and restores the baseline model before reusing a host. Check the last task's requests and side effects before resetting its mock queue; within a case, wait for a ready composer between tasks.

Keep independent cases separate. Named steps are useful inside a continuous scenario, not a replacement for separate tests just to share startup. When comparing changes, keep the worker count, artifact, and cache state comparable and record both launches and command wall time.

Use a dedicated `e2e` launch for first-activation data, different launch options, or scenarios that need fresh profiles or multiple instances. Record the reason in the [owning directory's README](functional/README.md) and preserve the isolation options. Use `folderHost.restart()` when only the process needs to restart, and reacquire the sidebar from the fixture afterwards. Manually owned hosts use bounded `closeElectronHost(app)` in `finally`.

For tests that edit a closed task's persisted rows, click Close Task and await `waitForTaskRelease` before taking a baseline or writing fixtures. The composer may be visible before teardown finishes. Reopen through the UI to verify the stored scenario.

### Available Fixtures

The test fixtures provide the following objects:

- **`sidebar`** - Playwright Frame object for the Dline extension's sidebar
- **`helper`** - E2ETestHelper instance with utility methods
- **`page`** - Playwright Page object for the main VS Code window
- **`app`** - ElectronApplication instance for VS Code
- **`server`** - Mock API server for backend testing

### Common Patterns

#### Authentication
```typescript
// Sign in with test API key
await helper.signin(sidebar)
```

#### Chat Interactions
```typescript
const inputbox = sidebar.getByTestId("chat-input")
await inputbox.fill("Your message")
await sidebar.getByTestId("send-button").click()
```

#### Mode Switching
```typescript
const actButton = sidebar.getByRole("switch", { name: "Act" })
const planButton = sidebar.getByRole("switch", { name: "Plan" })
await actButton.click() // Switch to Plan mode
```

#### File Operations
```typescript
import { addSelectedCodeToDline, openTab } from "./utils/common"

// Open file explorer and select code
await openTab(page, "Explorer ")
await page.getByRole("treeitem", { name: "index.html" }).locator("a").click()
await addSelectedCodeToDline(page)
```

#### Settings Navigation
```typescript
await sidebar.getByText("settings").click()
await sidebar.getByTestId("tab-api-config").click()
```

### Using the Recorder with Debug Mode

The `--debug` flag enables Playwright's interactive debugging features:

1. **Start debugging session:**
   ```bash
   npm run test:e2e -- --debug
   ```

2. **Playwright will open:**
   - A VS Code window with the Dline extension loaded
   - Playwright Inspector for step-by-step debugging
   - Browser developer tools for element inspection

3. **Recording interactions:**
   - Use the "Record" button in Playwright Inspector
   - Interact with the VS Code interface
   - Playwright generates test code automatically
   - Copy the generated code into your test files

4. **Debugging existing tests:**
   - Set breakpoints in your test code
   - Use the "Step over" button to execute line by line
   - Inspect element selectors and page state
   - Modify selectors and retry actions

### Test Environment

The test environment includes:

- **VS Code Configuration:**
  - Disabled updates, workspace trust, and welcome screens
  - Extension development mode with Dline loaded
  - Temporary user data and extensions directories

- **Mock API Server:**
  - Binds to an available loopback port for each test
  - Provides mock responses for Dline API calls
  - Supports authentication, chat completions, and user management

- **Test Workspaces:**
  - Single-root workspace with HTML, TypeScript, and README files
  - Multi-root workspace with Python provider examples
  - Configurable through fixtures

### Best Practices

1. **Use semantic selectors:**
   ```typescript
   // Good - uses test IDs
   sidebar.getByTestId("chat-input")
   
   // Good - uses roles and accessible names
   sidebar.getByRole("button", { name: "Send" })
   
   // Avoid - brittle CSS selectors
   sidebar.locator(".chat-input-class")
   ```

2. **Wait for elements:**
   ```typescript
   await expect(sidebar.getByText("Loading...")).toBeVisible()
   await expect(sidebar.getByText("Complete")).toBeVisible()
   ```

3. **Keep tests isolated:**
   - Use the run-scoped user-data directory (`/tmp/dline-e2e-launch/<run-id>/`) and workspace fixtures.
   - Keep that path short: VS Code's POSIX IPC socket lives under `user-data` and is limited to 108 bytes.
   - Do not depend on state left by an earlier test.

4. **Handle async operations:**
   ```typescript
   // Wait for API responses
   await expect(sidebar.getByText("API Request...")).toBeVisible()
   await expect(sidebar.getByText("Response received")).toBeVisible()
   ```

5. **Test both success and error cases:**
   ```typescript
   // Test successful flow
   await helper.signin(sidebar)
   
   // Test error handling
   await expect(sidebar.getByText("API Request Failed")).toBeVisible()
   ```

### Debugging Tips

- Use `page.pause()` to pause execution and inspect the current state
- Add `console.log()` statements to track test progress
- Use `--headed` flag to see the browser window during test execution
- Check video recordings in `test-results/` for failed tests
- Use browser developer tools to inspect element selectors

### Environment Variables

- `DLINE_E2E_TESTS_VERBOSE=true` - Enable verbose logging
- `CI=true` - Adjusts timeouts and reporting for CI environments
- `GRPC_RECORDER_ENABLED=true` - Enable gRPC recording for debugging
- `DLINE_E2E_PROFILE` - Select `auto`, `mock-openai`, `deepseek`, or `openai-compatible`
- `DLINE_E2E_WORKERS` - Override the base runner's worker count; Functional pins one worker per directory in its own config
- `DLINE_E2E_CDP_PORT` - Set the first CDP port; each worker adds its worker index

Each Playwright worker prepares a reusable state template. Mock tests use generated profiles instead of real credentials or user state. The base fixtures copy the template into test-scoped temporary Dline directories under the current run ID. A shared `folderHost` starts from the same template but owns its directories for the life of the worker. Use the fixture's paths for assertions, and never read or clean another run's state.

Generated live profiles use `high` reasoning effort. GitHub Actions creates only profiles whose corresponding credential
is configured:

- DeepSeek secret: `DLINE_E2E_DEEPSEEK_API_KEY`; optional vars: `DLINE_E2E_DEEPSEEK_BASE_URL`, `DLINE_E2E_DEEPSEEK_MODEL_ID`
- OpenAI-compatible secret: `DLINE_E2E_OPENAI_COMPATIBLE_API_KEY`; optional vars: `DLINE_E2E_OPENAI_COMPATIBLE_BASE_URL`, `DLINE_E2E_OPENAI_COMPATIBLE_MODEL_ID`

The required Work gate uses the local mock OpenAI-compatible profile, with Linux smoke and daily runs on Linux, macOS, and Windows. Keep explicit live-profile diagnostics separate from this packaged gate.

## Required Coverage Matrix

Only tests that launch VS Code and operate the Dline Webview count as product E2E. Preprocessing tests validate the
isolated harness but do not count as product E2E coverage.

### Isolated State And Profiles

- [x] Use worker-owned subdirectories beneath `%TEMP%/.dline-e2e` for `DLINE_DIR` and `DLINE_HOME_DIR`, and beneath
  `%TEMP%/dline-e2e` for `DLINE_DOCS_DIR`.
- [x] Copy only `settings/api_profiles.json` and `secrets/**`; never copy root `secrets.json` or task/user state.
- [x] Remove the isolated state after each worker and test.
- [x] Seed mock, DeepSeek, and OpenAI-compatible profiles with `high` effort when credentials are available.
- [x] Launch VS Code with the isolated state and show the prepared profiles in Settings.

### Settings And Provider Profiles

- [x] Rename a profile through the Webview, verify `api_profiles.json`, reopen VS Code, and verify the renamed profile.
- [x] Modify `providers/deepseek.json` while VS Code is running, observe the new model in the provider selector, select it,
  and verify the selected model ID in `api_profiles.json`.
- [ ] Select every registered provider through the Webview and verify the provider/profile write.
- [ ] Persist each provider's API key through the Webview into `secrets/api_keys.json`, without embedding it in
  `api_profiles.json`.
- [ ] Persist structured Bedrock and SAP credentials into `secrets/provider_secrets.json` and verify them after reopen.
- [ ] Cover OpenAI-compatible custom base URL, model ID, API endpoint, service tier, thinking, prompt cache, context,
  output limit, pricing, custom headers, Azure options, and streaming usage settings.
- [ ] Verify each edited Settings value immediately, on disk, and after reopening VS Code.

### Task And Model Synchronization

- [x] Send a chat message through the Webview and assert the mock API response is rendered.
- [ ] Apply profile context/pricing changes to the active Task immediately.
- [ ] Rename the active Task profile and verify the Task model display follows the stable profile ID.
- [ ] Switch a Task-local profile and verify both the displayed profile and context limit change together.
- [x] Run an optional live minimal turn for a configured DeepSeek or OpenAI-compatible profile.

### Tools, Approval, And Continuation

- [x] Exercise `read_file` with auto-approve and with explicit Approve/Reject interaction.
- [x] Exercise `write_to_file` and `replace_in_file` through real tool calls and verify workspace files.
- [x] Exercise `execute_command` through real approval, verify command output, and verify completion state.
- [x] Cancel a running Task from the Webview and verify the Task can resume from the visible Resume interaction.
- [x] Verify approval, retry, cancel, and resume buttons perform their named action instead of only changing UI state.

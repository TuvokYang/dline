# Capability Functional E2E

Focused regressions for MCP, server tools, Rules, Workflows, Skills, capability settings, and toggle persistence.

## Dedicated Launches

The current cases need data in place before extension activation.

| File | Why it launches separately |
| --- | --- |
| `server-tools-runtime.test.ts` | Seeds the Provider Profile and API format required by each scenario before launch. |
| `global-capability-settings.test.ts` | Seeds capability fixtures and legacy toggles for the Settings v2 migration, with OS-home isolation. |
| `mcp-feature-welcome.test.ts` | Seeds legacy task history and MCP configuration; restart cases launch the process again. |

The Web Fetch cases use the pinned Chromium seed in `tmp/e2e-puppeteer-cache/`. They copy it to isolated per-test directories; do not download a browser in each scenario. See the [E2E authoring guide](../../README.md#writing-tests) for fixture selection and cleanup.

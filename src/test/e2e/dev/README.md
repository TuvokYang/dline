# Development E2E

This directory contains focused coverage for small feature changes that require VS Code, plus development-only fault injection, forensic capture, and narrow reproductions. These tests are not part of the required work or functional gates.

## Naming

Use one of these readable forms:

- `bug-<behavior>.test.ts`
- `feature-<behavior>.test.ts`
- `issue-<number>-<behavior>.test.ts`

Do not use Memory Bank object IDs as test names.

## Contracts

- Reuse the `e2e` fixture and Mock Provider; never use real credentials or user task history.
- Keep workers at `1`, retries at `0`, and retain traces on failure through `playwright.dev.config.ts`.
- Write diagnostic JSON and screenshots only through `testInfo.outputPath(...)`.
- Follow the [engineering guide](../../../../.agents/rules/engineering-guide.md) when choosing a tier. Do not move a case into Functional just because it is stable, or into Daily Work just because it is user-visible.

Run one focused dev test with a unique run ID:

```powershell
$env:DLINE_E2E_RUN_ID = "dev-webview-layout-20260917"
npm run e2e:dev -- src/test/e2e/dev/bug-webview-blank-layout.test.ts --project "development e2e tests" --workers=1 --retries=0
```

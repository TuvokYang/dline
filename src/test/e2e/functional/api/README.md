# API Functional E2E

## Shared Host

- `runtime-telemetry.test.ts` exercises diagnostics and export with `folderE2e`.

## Dedicated Launches

| File | Why it launches separately |
| --- | --- |
| `openai-chat-cache-prefix.test.ts` | Seeds conversation data before starting VS Code. |
| `openai-responses-cache-growth.test.ts` | Seeds conversation data before starting VS Code. |

`e2e-fixture-isolation.test.ts` and `profile-preprocess.test.ts` exercise fixtures or preprocessing without launching VS Code. See the [E2E authoring guide](../../README.md#writing-tests) for cleanup and isolation.

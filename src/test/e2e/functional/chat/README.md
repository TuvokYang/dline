# Chat Functional E2E

## Shared Host

- `chat-input-queue.test.ts`: both cases, including a real process restart through `folderHost.restart()`.
- `chat-rendering-journey.test.ts`.

## Dedicated Launches

| Case | Why it launches separately |
| --- | --- |
| `chat-floating-controls.test.ts` | Sets `DLINE_EXPERIMENTAL_AGGRESSIVE_RENDERING` at startup. |
| `chat-history-submitted-facts.test.ts` | Seeds `dlineDocsDir` before first launch to exercise history import. |
| `completion-browser-rendering.test.ts`, completion, reasoning and Browser Session case | Seeds a private pinned Chromium executable and local browser settings before launch; all three steps use that host. |
| `completion-browser-rendering.test.ts`, link and drop case | Seeds profile settings and workspace files before launch. |

Keep diagnostic screenshots bounded and make sure screenshot capture cannot prevent host cleanup. See the [E2E authoring guide](../../README.md#writing-tests) for fixture selection.

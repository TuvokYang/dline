# Chat Functional E2E

## Shared Host

- `chat-input-queue.test.ts`: both cases, including a real process restart through `folderHost.restart()`.
- `chat-rendering-journey.test.ts`.
- `completion-browser-rendering.test.ts`: completion replies, restored reasoning, and Browser Session rendering.

## Dedicated Launches

| Case | Why it launches separately |
| --- | --- |
| `chat-floating-controls.test.ts` | Sets `DLINE_EXPERIMENTAL_AGGRESSIVE_RENDERING` at startup. |
| `chat-history-submitted-facts.test.ts` | Seeds `dlineDocsDir` before first launch to exercise history import. |
| `completion-browser-rendering.test.ts`, second case | Seeds profile settings and workspace files before launch. |

Keep diagnostic screenshots bounded and make sure screenshot capture cannot prevent host cleanup. See the [E2E authoring guide](../../README.md#writing-tests) for fixture selection.

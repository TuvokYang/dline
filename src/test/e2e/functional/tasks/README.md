# Task Functional E2E

## Shared Host

- `task-edit-modes.test.ts`: foreground diff editing and background writes.
- `task-subagent-output.test.ts`: both cases.
- `task-lifecycle.test.ts`: composer and draft ownership, including the DeepSeek streaming draft case. The three OpenAI Responses cases use a separate shared host with one prelaunch GPT-5.6 Profile seed. Each case identifies its own Task and waits for release before passing on that host.
- `checkpoint-after-compaction.test.ts`: all four cases share a worker host seeded with checkpoint and compaction settings before launch. Each case starts a distinct Task and waits for it to close and release its lock before rewriting history or handing the host to the next case.

## Dedicated Launches

| File or case | Why it launches separately |
| --- | --- |
| `task-tools.test.ts` | The first case has not reached its provider request on the shared host; background command and cancel cases seed the workspace before launch. |
| `task-capability-resources.test.ts` | Uses a source launch with `e2e.use({ installVsix: false })`. |
| `task-lifecycle.test.ts`, cancel/resume/follow-up case | This journey has not reached its first provider request on the default shared host. |
| `away-mode.test.ts` | Sets `DLINE_EXPERIMENTAL_AWAY_MODE` at startup. |

See the [E2E authoring guide](../../README.md#writing-tests) for fixture selection and cleanup.

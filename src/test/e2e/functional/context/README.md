# Context and Compaction Functional E2E

Focused regressions for context accounting, compaction, condense behavior, focus-chain history, mode changes, and recovery.

## Dedicated Launches

The current cases supply compaction settings or task state before activation.

| File | Why it launches separately |
| --- | --- |
| `compaction.test.ts` | Seeds scenario-specific thresholds or caps before launch. The calibration case enables Auto Compact in the running host and continues the same task. Cases that verify persistence across a process restart still restart. |
| `compaction-tool-pairing-matrix.test.ts` | Seeds manual-compaction settings before launch. Recovered-history cases close the task, wait for its stores to be released, seed the conversation, and reopen it from History in the same VS Code process. |

See the [E2E authoring guide](../../README.md#writing-tests) for fixture selection and cleanup.

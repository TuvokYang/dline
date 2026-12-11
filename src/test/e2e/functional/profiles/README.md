# Profile and Settings Functional E2E

## Shared Host

- `settings-general-terminal.test.ts`: the terminal output and handoff journey, the Windows PowerShell foreground/background case, and the settings persistence and shortcuts case share one host. The persistence case runs last and still restarts VS Code with the same settings store before checking the controls and shortcuts. The cases remain independently selectable.
- `anthropic-thinking-manual.test.ts`: six independently selectable cases share a host seeded with a distinct Profile per case. The four persistence cases still restart VS Code, and each completed task releases its storage before the next case uses the host.
- `settings-api-profiles.test.ts`: provider/API-key coverage and Codex model controls share the default host. Each case adds and removes its own Profile through Settings; the Codex case restores the sidebar size after checking the three widths.

## Dedicated Launches

| File or case | Why it launches separately |
| --- | --- |
| `model-configuration.test.ts` | The model-tier case seeds profile data and verifies persistence after restart. The mode-specific profiles case has not been stable on the shared host, so this file retains its independent launches. |
| `settings-api-profiles.test.ts`, credential restart and DeepSeek catalog cases | The credential case seeds Profiles and secrets before launch and verifies a real restart. The DeepSeek case needs its catalog seeded before first load. |
| `settings-environment-manager.test.ts` | Uses `e2e.use({ mockConda: true })` to change the launch environment. |
| `settings-ui-language.test.ts` | Keeps isolated source hosts for locale, restart and multi-instance scenarios. The typography check also retains its own launch: after a streaming-task case on the same host, a language option did not open reliably. |
| `profile-failure-recovery.test.ts` | Seeds the profiles needed to exercise failure and recovery. |
| `profile-catalog-multi-instance.test.ts` | Verifies catalog behavior across distinct VS Code instances. |

See the [E2E authoring guide](../../README.md#writing-tests) for fixture selection and cleanup.

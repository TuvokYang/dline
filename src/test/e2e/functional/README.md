# Functional E2E

This directory contains stable, focused VS Code E2E regressions grouped by owning domain:

- `api/`: providers, request/response contracts, caching, diagnostics, fixture isolation, and profile preprocessing.
- `capabilities/`: MCP, server tools, Rules, Workflows, Skills, and capability toggles.
- `chat/`: composer behavior, message windows, rendering, panels, commands, completions, and tool presentation.
- `context/`: context accounting, compaction, condense, focus-chain history, mode changes, and recovery.
- `profiles/`: model configuration, profile catalogs and switching, persistence, environment management, and Settings UI.
- `tasks/`: lifecycle, history, interactions, checkpoints, tools, subagents, approvals, Away Mode, and recovery controls.
- `performance/`: latency, concurrency, resource growth, and bounded runtime behavior (no checked-in test yet).

Tests should assert user-visible controls, settings effects, input/output behavior, and only the minimum provider contract required by the scenario. Daily end-to-end user journeys belong in `../work/`; development-only fault injection and forensic diagnostics belong in `../dev/`.

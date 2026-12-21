---
name: executing-diagram-task
description: Use after diagram-driven Task design approval to implement in dependency order, test real connections, and accept the Task locally and the Workstream as a whole.
---

# Executing a Diagram Task

## Preconditions

Use after `diagram-driven-task`. Read the confirmed Workstream spec and Task Graph, Task goals, design, plan and progress. For v2, topology lives only in the two `spec.md` files. For v1 retain the existing layered Workstream spec and Task plan. No additional YAML ledger. Scope implementation to the approved regions; wait only on actual conflicts. Do not proceed through unresolved blockers or claim a deferred prerequisite has landed.

## 1. Freeze and verify the baseline

Reference the current diagram ids and revision, relevant VER ids, dependencies and owning regions in the plan. Load `verify-architecture-diagrams` for build, selection and triage. Build the typed Skill caller using `npx --no-install tsc -b .agents/skills/verify-architecture-diagrams`. Stop on compilation errors. Use this invocation from the repository root:

```bash
node .agents/skills/verify-architecture-diagrams/dist/verify.js --workstream .memory-bank/workstreams/<WS> --stage refinement --scope task:<id> --json
```

For v2 review the expanded graph and aggregate refinement gate, not only this diagnostic. For v1 omit `--stage` and `--strict` throughout. Never bypass mutation checks. Resolve any new architecture decision before editing. Preserve baseline inputs and expected observations for connected and disconnected tests.

## 2. Implement in dependency order

Follow the delivery DAG and implement prerequisites before consumers. Within a box establish the writer and lifecycle first. Verify the real emitter and receiver, construction, registration, cleanup and order. Every public capability must lead to a concrete internal function; every reported fact must be observed. Bind exact source symbols in the Task diagram, never a second registry. No dummy adapters, unapproved writers or dependency grants from file ownership. A new contract returns to the owning design and review before further implementation.

## 3. Inspect code and behavior

Run `--stage implementation` for the Task, `--scope code-conformance`, then `--scope all --strict`. Check all newly discovered relationships, not only expected edges. Exercise public inputs through actual composition. Assert consumer output and side effects, cancellation, failure, recovery and teardown. For critical links break only the intended connection or inject an equivalent targeted fault and prove the same consumer assertion detects it. Never substitute a mode change for disconnection.

## 4. Accept locally, then together

Compare every required claim to the latest observation, including real wiring and failure behavior. Record evidence in Task progress with changed regions and limitations. Run the local diagnostic before marking complete. Then use `--scope cross-task`, `--scope expanded` and the full `--scope all --stage acceptance --strict --json` after integrating all Tasks. Check actual coverage denominators and open issues against the approved design. Local checks never replace the aggregate. Update only affected progress and status records.

Report machine verdict, stage, coverage, self-test, counts and exit, separately listing manual evidence and remaining risk. Follow the verification skill for exact parser limits. A tool failure with inadequate independent evidence, an actual violation, a missing receiver, a failed required claim or a changed unapproved boundary stops affected delivery. Never report an unverified machine claim as conformant.

Keep deferred edges pending until the responsible Task has wired and verified them.

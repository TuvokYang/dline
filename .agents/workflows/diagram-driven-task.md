---
name: diagram-driven-task
description: Use to define a diagram-driven Workstream, freeze its black-box contracts and verify Task specs locally and together before implementation.
---

# Diagram-Driven Task

## Preconditions

Read the authorized target, current implementation, tests, owner records, blockers and coordination state. Do not opt unrelated or historical objects in. Design work does not authorize implementation, Git writes or external actions. Resolve only material user decisions with the user. A waiting region fences that region only.

## 1. Design the top level

Load `designing-workstream-diagrams`. For new v2 work, write the Workstream spec first: responsibilities, single writers, lifetimes, public calls and facts, required ports, failure/cleanup obligations and full acceptance ids. Internal algorithms and classes wait for the Task. Inspect producers and consumers before assigning owners. Put delivery order and integration in the Workstream plan's Task Graph.

Load `verify-architecture-diagrams`. Build the Skill entry with `npx --no-install tsc -b .agents/skills/verify-architecture-diagrams`. Stop if compilation fails. From the repository root run:

```bash
node .agents/skills/verify-architecture-diagrams/dist/verify.js --workstream .memory-bank/workstreams/<WS> --stage design --strict --json
```

Review the gate, open obligations, coupling and authority. Obtain independent review and user confirmation for architecture changes before implementation. Never accept a green shell status as the design decision.

## 2. Refine the Task

Read `goals.yaml` for ownership, acceptance and VER ids. Write `spec.md` for each Task: which parent it expands, functional groups, real private dependencies, exact delegation, source bindings and edge obligations. Use `plan.md` only for steps and how to test each claim. Record observations and limitations in `progress.md`. No parallel YAML topology.

Use the same compiled command with `--stage refinement`. Diagnose `--scope task:<id>`, `box:<id>` and `refinement:<box>` without strict mode. Inspect both incident directions and return paths; never audit only the Task's own files. Run `--scope expanded`, `--scope cross-task`, then `--scope all --strict`. Review folded missing, extra and unknown relations, provenance, exact SCCs and raw vs business cohesion. Resolve a parent's contradiction at the parent. A future box may remain pending only when explicitly deferred, independent of this Task's required claims and identified with its owner. This is not an aggregate pass.

## 3. Implement and accept

When approved, invoke `executing-diagram-task`. Reopen the design if a new authority, contract, lifetime or outward dependency is needed. After implementation inspect the Task, then the whole Workstream including source and behavior. Report checked claims, outstanding connections with owners and unverified claims separately, preserving the original machine result and separate manual evidence.

## Existing v1 and failure handling

For `diagram-driven-v1` retain the L0–L5 spec and annotated Task plan. Use the same compiled entry without v2 gates. Run the Task diagnostic, cross-task for shared changes and full aggregate. Do not create v2 records by fallback. For other modes stop and resolve applicability first.

Follow `verify-architecture-diagrams` for error attribution, bounded manual checks and report fields. Never advance an unresolved dependency, failed required test, material contradiction, unapproved contract change or unverified safety claim. Never use a missing parser feature, a write permission or a change to status as evidence.

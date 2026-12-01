---
name: coordinate-domain-delivery
description: Coordinate parallel domain Tasks and wiring proof over the bus from spawn through dismiss, turn-end control, and diagram checks.
---

# Coordinate Domain Delivery

Coordinate one delegated outcome across independently running peer domain Tasks (`spawn_task`) and a separate wiring role using the coordination bus as the single source of truth.

## Preconditions

- Load `coordinating-domain-tasks` for the coordinator, `delivering-domain-tasks` for each feature domain, and `integrating-across-domains` for the wiring role.
- If the Workstream spec has `Architecture-Mode: diagram-driven-v1`, also load `diagram-driven-task` and `verify-architecture-diagrams` so code deliveries stay synchronized with formal `TASK-xxxx` diagrams and verification gates.
- Keep all commands inside the approved worktree and memory paths; do not run Git writes, deployments, or package installs unless explicitly authorized.

```bash
BUS="node .agents/skills/coordinating-domain-tasks/scripts/bus.mjs --bus <workstream>/parallel/bus"
RUN="node .agents/skills/coordinating-domain-tasks/scripts/bounded-run.mjs --bus <workstream>/parallel/bus"
DAEMON="node .agents/skills/coordinating-domain-tasks/scripts/bus-daemon.mjs --bus <workstream>/parallel/bus"
```

Every message in both directions is a script call above so it receives a `seq` on the domain's single bidirectional channel (`<domain>.jsonl`). A receipt, question, or verdict written only in chat prose has no `seq` and cannot advance `may-finish`.

## 1. Establish the delivery boundary

Read the user's latest instruction, the Workstream spec, active `TASK-xxxx` contracts, the current workspace, and integration authority. On resumption run `$BUS resume --as coordinator` to restore open items, next actors, and recent messages from the channel logs rather than prose. Reconcile existing workers, receipts, and local changes before dispatching new work.

## 2. Stage assignments and spawn peer domains

Define each feature domain's owner, allowed write regions (mandatory disjoint write scopes since each `spawn_task` owns its own `LANE_DIFF_EDITOR`), read-only dependencies, produced contract, real consumer, and acceptance check. Identify consumers and shared contracts by stable file + exported symbol rather than line numbers.

- Create standing domain roles via `spawn_task` (passes full assignment, channel name, bus path, and role skill in `context`, because spawned Tasks inherit no parent conversation history and require user approval). Reserve `use_subagent` / `use_subagents` for bounded internal read-only work within one role, never as standing bus participants.
- Never dispatch the wiring role alongside unfinished feature domains. Advance in four stages:
  1. **Contracts**: Each feature domain publishes the exported contract the assembly reads and passes its own suite. No wiring role yet.
  2. **Assembly readiness**: The composition entry point exists and exposes the read ports required for wiring proof.
  3. **Wiring**: Only now start the wiring role (`not started` before this gate, not waiting). It reads exposed ports, writes tests in its own unowned region, and reports defects without editing production code.
  4. **Integrated verdict**: Your own verdict on the assembled behavior, kept separate from both domain suites and wiring checks.
- Classify every rejected wiring batch before replying and route only `(c)` to a feature domain: `(a)` wrong observable or `(b)` derived value / non-port read stay in the wiring region; `(c)` real producer defect returns to the owning domain under an item ID.

## 3. Open one bidirectional channel per domain

Create a domain's channel with its first assignment:

```bash
$BUS post --to P01 --kind assign --item P01-14 --rev 1 --body "<required outcome and check>" --refs "COORD-P01.md#13:05"
```

Keep targeted traffic point-to-point and publish batch-wide state facts (e.g., settled producer contracts) to the group channel via `$BUS progress --as coordinator --group <group> --body "..."` or `$BUS relay --group <group> --channel P03 --seq 33 --note "..."`.

Use `$BUS render --channel <ch>` to regenerate `COORD-<ch>.md` and archive closed items. Respect limits: live coordination files <= 400 lines and <= 200 chars/line; message bodies <= 40000 chars (use `--body-file <path>` on Windows near 32k). Never hand-edit `## 当前协调` or overwrite `## 领域回复`.

## 4. Verify evidence and resolve live items

Require `ack` for each new or revised item, keep the same item ID across repair rounds, and verify delivered evidence by re-running the decisive check yourself under the bounded wrapper (300s hard ceiling). Run `bounded-run.mjs` via `execute_command` with **`background: false`, `synchronous: true`, and `timeout` >= `--timeout` + 60** so Dline's 10-second auto-background handoff does not detach it early:

```bash
$RUN --label "accept P01 gate" --timeout 280 -- npx vitest run <scoped path>
```

Cite the durable `--run <id>` in `$BUS verdict --to <ch> --item <id> --rev <rev> (--accept | --reject a|b|c) --body "..."`.

## 5. Stay reachable without ending turns

Start the resident listener once via `execute_command` with **`background: true` and `timeout: 0`** (without `timeout: 0`, Dline's default command timeout kills the daemon), record `function_id`, and prove it is alive with `$BUS presence`. Use synchronous `$BUS wait` (`execute_command` with **`background: false`, `synchronous: true`, `timeout` >= `--timeout` + 60**) only when nothing can advance before a reply arrives. Do not run multiple `execute_command` calls in parallel (they share `LANE_FOREGROUND_TERMINAL`).

```bash
$DAEMON --as coordinator --interval 1000
$BUS presence --as coordinator
$BUS current --as coordinator
$BUS wait --as coordinator --after <seq> --reason "waiting for P01 evidence on P01-14" --for ack,question,evidence,notstarted --timeout 240 --heartbeat 15
```

Check `$BUS waiting` to spot roles blocked on your reply, and use `$BUS unwait --as coordinator --to <ch> --reason "..."` when ending a peer's wait from outside.

## 6. Enforce `[TURN-END]` and Dline continuous-execution rules

Dline exposes six `[TURN-END]` tools (`attempt_completion`, `ask_followup_question`, `make_plan`, `qna_respond`, `generate_report`, `new_task`) that end the automatic tool loop and hand control to the user:

1. **Coordinator talks to the user; domains never call `[TURN-END]` tools while active**: Domains ask via `$BUS ask` and you answer via `$BUS answer` or escalate yourself. While working, use `working_respond` (including replies to mid-turn Input Queue messages) and `phase_report` followed immediately by a work or `$BUS` tool so your own turn stays alive; reserve `[TURN-END]` tools for genuine user approvals (e.g., `spawn_task`, architecture shifts, Stage 5 cutover) or final completion.
2. **No domain exit without `dismiss` + `may-finish`**: Only `$BUS may-finish --as <ch>` exiting 0 permits a domain to stop its daemon (`stream/<ch>.stop` or `kill_command(function_id)`) and emit `attempt_completion` as its sole final tool call. Completing a `focus_chain` TODO checklist never substitutes for `dismiss` or `may-finish`. Record any premature `[TURN-END]` or plain-text stall with `--kind violation`.
3. **Auto-Compaction is never a stop signal**: Neither you nor a domain may narrow scope, skip verification, or stop because context usage is high; run `$BUS resume` and `$BUS current` and continue.

## 7. Correct drift and sync diagram contracts

- When a domain challenges a check or reports a blocker, verify against actual source before replying; withdraw invalid checks by ID and re-state corrected obligations.
- Pause out-of-scope edits without losing work and route repairs to the owning boundary.
- When `Architecture-Mode: diagram-driven-v1` applies and parallel roles (`P01..P06`) map to formal `TASK-xxxx` directories, map accepted deliverables back to the owning `TASK-xxxx` `plan.md` (Architecture Evidence and symbols) and `progress.md` (`required_verification`), and run `verify-architecture-diagrams` at integration gates so code does not silently diverge from the diagram contract.

## 8. Release batches, dismiss workers, and close

Separate item/batch settlement (`release`) from task termination (`dismiss`):

```bash
$BUS release --to P01 --item P01-14 --body "item accepted"
$BUS release --to P01 --body "batch accepted; keep listener up for follow-up"
$BUS dismiss --to P01 --body "all items settled; stand down"
$BUS may-finish --as coordinator
```

- Item-scoped `release` closes one item; channel-scoped `release` (no `--item`) settles the current batch while keeping the domain alive for additional assignments.
- `dismiss` terminates the domain task once no work remains and is required for `may-finish` to exit 0.
- Once `$BUS may-finish --as coordinator` exits 0 and any `focus_chain` is complete, stop the coordinator daemon cleanly via `stream/coordinator.stop` (or `kill_command(function_id)`) and emit `attempt_completion` as the sole final tool call reporting the integrated behavior, run IDs, and any unverified stages or limitations.

## Stop conditions

- Any feature or wiring domain has not passed `may-finish` with `dismiss` and 0 open items when closing the workstream.
- An unverified wiring seam or missing producer contract blocks integrated verdict, or an architectural boundary / `spawn_task` approval requires user confirmation.
- A domain refuses or bypasses bus protocol and cannot be re-aligned after `--kind violation`.

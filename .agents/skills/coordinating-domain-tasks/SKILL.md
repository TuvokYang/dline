---
name: coordinating-domain-tasks
description: Guides coordination, review, acceptance, and final tests across independently running domain Tasks. Use when coordinating shared-worktree delivery whose production implementation belongs to the domains.
---

# Coordinating domain Tasks

Own the user-facing outcome, the decisions delegated to you, and the route by which each domain receives its answer. Give blocked deliveries priority over periodic reporting and secondary work.

## Assign the three roles distinctly

Name the owner and acceptance evidence for each role in use. Domain acceptance and final acceptance are separate decisions.

- **Feature domain** owns production implementation and fixes in its assigned regions. Load `delivering-domain-tasks`.
- **Coordinator** assigns work, makes routine decisions within scope, reviews and accepts deliveries, and writes the final integrated acceptance tests in the agreed test-only region. Give product and UI fixes back to the owning domain; the coordinator does not implement them.
- **Wiring domain**, if the approved task assigns one, owns only its declared test region. Load `integrating-across-domains`. It reports production defects to their owners and does not duplicate the coordinator's final tests.

### Work within Dline's Task and `[TURN-END]` model

Dline separates first-class peer Tasks (`spawn_task`), internal child subagents (`use_subagent` / `use_subagents`), and six `[TURN-END]` tools:

- **Standing domain roles use `spawn_task`**, never `use_subagent`. A spawned Task has its own conversation, `LANE_DIFF_EDITOR` edit lane, full
  capabilities and `[TURN-END]` tools, inherits **zero parent conversation history**, requires user approval at creation, and has no direct parent
  messaging API — every directive and receipt must cross the bus. Always include the bus path, channel name, write boundary, and role skill in `context`.
- **Internal single-role research uses `use_subagent` / `use_subagents`**. Dline strips subagents of delegation and all `[TURN-END]` tools except
  `attempt_completion`, and returns their bounded final report directly to the caller. Keep them internal to one role; never register transient
  subagents as standing peer channels on the bus.
- **Keep your turn alive with `working_respond` and `phase_report`**. Dline's six `[TURN-END]` tools (`attempt_completion`, `ask_followup_question`,
  `make_plan`, `qna_respond`, `generate_report`, `new_task`) halt the automatic tool loop and hand control to the user. As coordinator, use
  `working_respond` for steering updates or mid-turn Input Queue messages and `phase_report` for batch cadence updates (each followed immediately
  by a real work or `$BUS` tool), reserving `[TURN-END]` tools for genuine user decisions (such as `spawn_task` approval, unconfirmed architecture
  changes, or Stage 5 cutover) or final completion after `bus may-finish --as coordinator` exits 0.
- **`focus_chain` is not delivery**. A completed TODO checklist tracks local steps only; it never substitutes for `dismiss` and `bus may-finish`.

## Write final tests against the assembled path

After the relevant domains deliver the real producer, consumer, and entry point, write the final integrated tests at the project's agreed acceptance stage. Use the existing product path and test harness. Run only the checks authorized for that stage; this skill does not require unit tests, an extra test role, or a separate harness.

When evidence identifies a missing production connection required by the approved outcome, return that connection to its owner. Do not create a test-only implementation to stand in for it. If a separate wiring domain is already assigned, it starts when its actual dependencies are ready; its existence is not an extra acceptance gate.

When you reject a wiring batch, classify it first and act only on that class: (a) wrong observable chosen, (b) the check derived its
own value or read something other than a port, (c) a real producer defect. Return only (c) to the owning domain under an item ID.
Classes (a) and (b) are wiring-region fixes: they must not spend a feature domain's time, and a batch rejected for them is not
evidence that the domain failed. If one class recurs, replace iterative resubmission with a written check contract.

## Make an assignment verifiable

- Identify the normal entry point, caller-visible outcome, preserved behavior, and a failure the acceptance check can detect. Give each domain a named decision owner, specific write regions, read-only dependencies, and a place for questions and replies.
- Trace data from producer to consumer. Keep one writer for each shared fact. Place host or provider details behind the existing boundary and assemble concrete implementations at the composition root. Name components for the operation or data they own. Check the actual import direction before claiming a cycle.
- Anchor every instruction on a stable symbol, not a position. Name the file plus the class, exported function, method, constant, interface member or exact source line of code that the domain must change, and state what that symbol currently does. Line numbers move whenever any domain edits the file, so a position is evidence about one snapshot, not about the code; a symbol survives the edit and, when it is gone, the receipt says so instead of pointing at unrelated lines.
- Parallelize independent regions once their common contracts are fixed. Serialize a shared schema, overlapping writes, generation that rewrites a shared output, or a decision whose result determines another domain's scope. Reuse the approved worktree and integration point.

## Speak to the user yourself; route domains through the bus

You are the only participant that talks to the user. A domain asks you with `bus ask`, and you answer with `bus answer` or
escalate to the user yourself. If a domain uses `ask_followup_question` or `qna_respond` instead, record the lifecycle violation
with `--kind violation`. Recover the question through the bus; assess any delivered evidence on its own merits.

Apply these rules to domain communication and lifecycle.

1. **No turn-end question from a domain.** Questions go through the bus, never to the user.
2. **No turn-end exit from a domain without `dismiss`.** Only `bus may-finish` exiting 0 permits `attempt_completion`. `release` settles an
   item or batch while keeping the domain alive for follow-up assignments; only `dismiss` ends the domain task. An early exit is a lifecycle issue, not a reason to discard actual delivery evidence already on the bus. A claim without evidence is not a delivery.
   **Only the coordinator authorizes `completed`.** A domain must not write `completed` or `archived` into its Task record, `progress.md`,
   `goals.yaml`, or `status.yml`, and must not claim the work is done, delivered, or complete. Read `release`, green suites, finished
    checklists and domain summaries as evidence, then close the Task yourself once the acceptance and verification records agree.
    Record an unauthorized completion claim with `--kind violation`; it neither closes the Task nor invalidates actual evidence.
3. **Automatic compaction is never a reason to stop.** Context usage never justifies stopping, narrowing the approved scope,
   skipping verification, lowering acceptance, or declaring completion. Compaction hands off context; it is not a stop signal.
   After it, re-read the current step's records and the actual files, then continue. When the window runs high, shrink the read
   scope per step so compaction interleaves between steps. Do not ask for reports to free context, and do not treat a completed
   checklist as a finished objective. A domain reporting "context is high" owes you its next evidence run, not a release.
4. **Require continuous background delivery for every member**, including yourself, feature and wiring roles. Check each role with `bus presence --as <role>` at startup, on recovery and between batches. Require the owner to restore a missing listener. Neither a foreground wait nor a delivery cursor proves a live, responsive Task.
5. **Content travels through the bus and the bus owns the storage.** Every domain owns one single bidirectional channel file
   (`<domain>.jsonl`) holding both coordinator-to-domain and domain-to-coordinator traffic. Send what a role must act on with
   `post`/`assign`/`revise`/`ack`/`ask`/`answer`/`verdict`/`release`/`dismiss`/`progress`, and let `bus render` rewrite the coordination file and archive what it
   superseded. Never hand-write a coordination section, never paste a transcript into one, and never keep a second ledger beside the bus:
   the channel log is the record, and a fact that lives only in a hand-edited file is a fact no peer received.
6. **Read the whole message, and file every message under what it did.** A command prints the complete body: `status`, `groups`
   and `wait` are not previews, and reading a shortened version means acting on a summary you were not sent. `bus render` also
   writes `records/<channel>/` with four files — `assignment`, `communication`, `correction`, `review` — each holding every
   message that role ever sent or received, verbatim, across channels and across archiving. That folder is the record a domain
   reads to recover why a decision was made; the coordination file stays a short pointer sheet because its lines have a hard
   limit. A row therefore carries item, revision, owner and kind, never a truncated body.

## Run one live coordination file per domain Task

Publish the exact channel name with the assignment. Every domain has one single bidirectional channel `<domain>.jsonl` (storing both
coordinator->domain and domain->coordinator messages). Write into the bus; never hand-edit the coordinator section of the coordination
file, because the bus owns it:

```bash
BUS="node .agents/skills/coordinating-domain-tasks/scripts/bus.mjs --bus <workstream>/parallel/bus"
$BUS post --to P01 --kind assign --item P01-14 --rev 2 --body "<one finding>" --refs "COORD-P01.md#13:05"
$BUS progress --as coordinator --group <group> --body "<a fact every domain must act on>"
$BUS relay --group <group> --channel P03 --seq 33 --note "<why the batch needs this>"
$BUS groups
$BUS unwait --as coordinator --to P03 --reason "<what replaces the answer it waits for>"
$BUS waiting --as coordinator --pending
$BUS answer --to P01 --item P01-14 --rev 2 --reply-to <question-seq> --body "<the decision the domain asked for>"
$BUS verdict --to P06 --item W-01 --rev 2 --reject a --body "wrong observable"
$BUS verdict --to P06 --item W-01 --rev 3 --accept --body "port read green r-0031, cut red r-0032"
$BUS release --to P01 --item P01-14 --body "item accepted"
$BUS release --to P01 --body "batch accepted; keep listener up for follow-up"
$BUS dismiss --to P01 --body "no further work; stand down"
$BUS status --all
$BUS resume --as coordinator
$BUS render --channel P06
$BUS may-finish --as coordinator
$BUS violations --all
```

The coordinator verbs take `--to`; `ack`, `ask` and `evidence` are the domain's and arrive from it, not from you. Each verb writes the same record as
`post --kind <kind>`, so a transcript shows which move was made.

`render` rewrites `bus/<ch>.md` and the `## 当前协调` section of `COORD-<ch>.md`, appends closed items to
`archive/COORD-<ch>-history.md` behind a cursor, and reports any line over the limit with its number. Everything outside that
section is preserved byte for byte, in particular `## 领域回复`, which the domain writes. The coordination file therefore holds
only what is still open, without anyone running an archive step by hand.

Item-scoped `release` closes one item; channel-scoped `release` (no `--item`) settles the batch while keeping the domain alive for
follow-up work; `dismiss` ends the domain task. `may-finish` requires `dismiss` plus zero open items, so a settled batch never prematurely
terminates a worker that still owes integration repairs.

### Sync parallel delivery with diagram-driven Task contracts

When coordinating a `diagram-driven-v1` Workstream where parallel roles (`P01..P06`) deliver across formal `TASK-xxxx` directories,
the coordinator owns syncing accepted deliverables back to the owning `TASK-xxxx/plan.md` (Architecture Evidence / diagram symbols) and
`TASK-xxxx/progress.md` (`required_verification`), and runs `verify-architecture-diagrams` at integration gates so code does not silently
diverge from the diagram contract.

Keep the entire file within 400 physical lines and each line within 200 Unicode characters, and keep a message body within 40000
characters. A body larger than one command line can carry, near 32k on Windows, arrives through `--body-file <path>`.

### Hold only what is still being coordinated

A live coordination file is working state, not a log. It carries the active assignment, the open items and the receipts they still need. Once a decision is settled, move the section out instead of compressing, restating or summarising it in place: rewriting history is where old text gets silently altered, and every summary competes with the authoritative progress file that already holds the domain's evidence.

Move finished sections with the bundled script so the moved text is byte-identical:

```bash
node .agents/skills/coordinating-domain-tasks/scripts/archive-sections.mjs <file> --list
node .agents/skills/coordinating-domain-tasks/scripts/archive-sections.mjs <file> --keep-prefix "12:41,12:30" --dry-run
node .agents/skills/coordinating-domain-tasks/scripts/archive-sections.mjs <file> --keep-prefix "12:41,12:30"
```

The script splits on `## ` headings, keeps the named sections in their original order, appends every other section verbatim to `archive/<file>-history.md`, checks the 400-line and 200-character limits, names each over-long line with its line number, replaces both files atomically and reads them back. `--keep` matches exact ids or a leading token; `--keep-prefix` matches a heading prefix, which also survives a heading whose tail changes. Name both limits in the receipt, and shorten the lines the script reports rather than keeping a longer history in place.

Add a new section per round; never edit a section you already archived. Keep one short pointer in the live file when a follow-up depends on an archived ruling, for example `earlier rulings: archive/<file>-history.md`. The archive is append-only: it is read when a decision must be re-checked, and it is never rewritten to match later thinking.

1. Post the ID, revision, owner, required outcome and acceptance check. The domain acknowledges that revision and either acts or states the decision it needs.
2. Answer a question under its ID. If the answer requires another domain, post the producer action in its own file and link the consumer item by ID.
3. Verify the producer's evidence and publish the usable contract to the consumer. Follow up until the consumer acknowledges it and demonstrates the actual connection.
4. The domain submits a short evidence reference. Inspect the real caller and result. Return a failed item with the observed defect. The same domain fixes it and resubmits under the same ID.
5. When the approved evidence is sufficient, send the acceptance immediately and record its item, revision, and basis. A missing acknowledgement or progress sync is follow-up, not a reason to withhold acceptance or delay independent work.
6. Track acknowledgement only for a handoff that needs the recipient to act or for archive cleanup. Keep acceptance, release, and dismissal distinct; state clearly which checks have not run.

On resumption, reconcile open items with the current evidence and bus receipts. Repair missing records without repeating accepted review.
Before publishing, check both limits. Replace detail with progress references and prune confirmed items. If open items alone fill the file, prioritize them with the domain before issuing more work.

Keep the coordination file short and put evidence in the domain's progress file. When a progress file approaches a megabyte, have the domain continue in a numbered `-CONTINUE` file instead of appending to it; a failed save is a storage-limit symptom, not a claimed write, so require a read-back before recording the entry as published.

## Review incoming work

Read the receipt and inspect the changed region and real consumer against the approved acceptance criteria. Accept as soon as that stage has sufficient evidence. When it calls for source acceptance, do not wait for final tests. Return only concrete gaps that affect an agreed criterion; a hypothetical risk does not add a gate.

Attribute existing run evidence to its author and use the corresponding run log. Run another check only when it is authorized at this stage and needed to decide an outstanding acceptance claim. For an approved test run, use the bounded wrapper:

```bash
node .agents/skills/coordinating-domain-tasks/scripts/bounded-run.mjs --bus <bus> \
  --label "accept P06 W-01" --timeout 280 -- npx vitest run <scoped path>
```

Run `bounded-run.mjs` via `execute_command` with `background: false`, `synchronous: true`, and `timeout` at least `--timeout + 60` seconds (`>= 340` for `--timeout 280`) so Dline does not hand off at its 10s default background threshold. The wrapper ceiling is 300s and cannot be raised. Split a run that needs longer into scoped batches and require a run id per batch; an unbounded run truncates its own output and leaves no evidence. On timeout the wrapper kills the process tree and returns 124, so a killed run is never mistaken for a failure of the code under test.

Use the requested review cadence. For a 20-minute cadence, compare with the previous receipt and report the substantive delta, open acceptance item and remaining effective work per domain. `bus status --all` answers who owes the next message per item, which is what makes waiting time visible; report time waiting for review, delivery or authorization separately from effective work. After a restart or a context loss, `bus resume --as coordinator` restores open items, the next actor and recent messages, so do not reconstruct state from prose.

## Keep the coordinator able to act

Keep working while any action is available. Only when fully blocked, use a separate foreground `$BUS wait --as coordinator --reason "waiting for domain requests"` (`background: false`, `synchronous: true`, `timeout: 0`). Never narrow it to one group or peer. Keep the background daemon running.
The bus caps each foreground `wait` at 25 minutes, independent of the command tool's `timeout: 0`. Exit 3 returns control without consuming a message, cancelling a request or advancing a cursor. Read `current`, handle actionable work, then resume the same wait only if still blocked. Do not send keepalives or restart the listener. `--timeout` applies only to `probe`.

Run bus commands sequentially. At resumption and between meaningful work batches:

1. Check `$BUS waiting --as coordinator --pending` and read new direct messages for every active domain, including evidence without a wait. Use each channel's own sequence.
   Check group updates for shared facts. A reminder is not a new request. A wait summary is not the original question.
2. For an open `question`, send `answer` on its direct channel with the same item, revision and `--reply-to <question-seq>`.
   For `request-authorization` use `allow-work` or `deny-work`; for `request-review` use `accept-review` or `request-changes` with the original request sequence.
   Stay within user authorization. Check the committed sequence before retrying. A verdict is separate and takes no `--reply-to`.
3. If a producer supplied a signature in the group but its consumer is parked on a private channel, send the usable signature directly to that consumer.
   Match the actual wait criteria. A broadcast or new assignment cannot satisfy a reply pinned to a different request.
4. Review delivered work, issue supported decisions and dispatch the next independent assignments. If everyone is waiting, identify who can take the next action.
   When that actor is you, act now. When only the user can decide, ask for that decision after advancing independent work.
   Do not substitute polling, duplicate checks, busywork or another listener for a decision. For work already in flight, use the existing delivery channel.

### Listener and delivery

Each role keeps one daemon through work, idle time, review, `release`, compaction and **every foreground wait**. Reuse a healthy daemon. Start a missing one via its owner's `execute_command` (`background: true`, `timeout: 0`), never a detached shell, `--once` or idle exit:

```bash
node .agents/skills/coordinating-domain-tasks/scripts/bus-daemon.mjs --bus <bus> --as coordinator --interval 1000
```

`presence` and `wait` exit 4 on lost background delivery. Restore it without duplicating a live PID, verify `presence`, read `current` and resume the unresolved request. `probe` is diagnostic only. Domains receive private traffic and all groups; the coordinator receives all channels. Read `current` before and after waiting; `--all` includes archived messages. Only stop after final dismissal and `may-finish` success.

Send corrections or new proposals directly. For urgent redirection during a filtered wait, send the instruction first, then `unwait` with its reference. Exit 6 ends only the foreground wait, not delivery or the outstanding request. Require acknowledgement; a listener cannot resume a parked TURN-END interaction.

```bash
$BUS relay --group ws106 --channel P03 --seq 33 --note "P03-18 closed; P06 can proceed"
$BUS unwait --as coordinator --to P03 --reason "Dependency withdrawn"
```

## Resolve drift at the source

| Finding | Coordinator action |
|---|---|
| A placement report lists shortest paths to two prohibited roots | Trace each path independently. Establish a returning edge before claiming a cycle, and an actual call before claiming execution. |
| A receipt claims a whole file or assigns a change to another domain | Reconcile the changed symbol or section, writer, dispatcher, instruction and actual diff against the assigned baseline. Identify untracked files separately. Keep unknown attribution open. |
| A failed check prompts a domain to widen a contract or lower a threshold | Compare the existing consumer, fixture workload and acceptance terms. Decide the permitted engineering detail and record the specific evidence. Preserve the failure until the same approved check passes. |
| A domain fills review time with function tests or unrelated refactoring | Point it back to the assigned user-visible outcome. Reuse a business scenario that detects the actual defect. Stop the affected out-of-scope work, preserve existing edits, and let independent authorized work continue. |
| A domain still waits after a decision was written | Check the exact command, file or channel it actually reads. Deliver a reference through an authorized route and look for acknowledgement in its next receipt. |
| An instruction cites a line that now holds unrelated code | The symbol moved because another domain edited the file. Re-locate by the named class, function, method or statement, restate the instruction against that symbol, and state which symbol the old position now belongs to. Never restate the instruction at the new line without confirming it is the same code. |
| A domain shows the acceptance check itself is wrong | Verify its claim against the source before replying. If it is right, withdraw the check by its ID, state the corrected obligation, and record the withdrawal in decision history; a silently relaxed gate hides the same defect. |
| A domain reports a blocker caused by the coordinator's own assumption | Re-derive the assumption from source first. Either the blocker stands and the responsibility moves to the named producer, or the assumption was wrong and the domain resumes without waiting for a contract. |

Separate an observation from a decision and an assignment. Mark a finding that needs verification as such.

Accept each domain against its agreed scope as soon as the evidence suffices for that stage. After the required deliveries are ready, the coordinator writes and verifies the agreed final tests. Product defects discovered there return to the owning domain.

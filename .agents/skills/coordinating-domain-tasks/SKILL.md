---
name: coordinating-domain-tasks
description: Guides the coordinator of independently running domain Tasks. Use for shared-worktree ownership, architecture decisions, progress reviews, drift correction and acceptance across domains.
---

# Coordinating domain Tasks

Own the user-facing outcome, the decisions delegated to you, and the route by which each domain receives its answer. Give blocked deliveries priority over periodic reporting and secondary work.

## Assign the three roles distinctly

A workstream has three participant roles. Name each role's owner and its own release evidence; they are never the same gate.

- **Feature domain** owns production regions and proves its caller-visible outcome. Load `delivering-domain-tasks`.
- **Wiring domain** owns one test-only region, proves that the assembled regions connect, and reports defects without fixing them.
  Load `integrating-across-domains`. Assign it whenever per-domain suites pass but nothing exercises the assembly.
- **Coordinator** owns assignments, acceptance and integration. It routes each reported defect to the region that owns it.

A wiring domain never verifies its own repair, and a feature domain never declares the assembly connected. When the same person must hold both,
make the two acceptances separate items with separate evidence.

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

## Start the wiring role after the contracts settle

Feature domains and a wiring role must not be dispatched at the same moment. A wiring check asserts a contract its owner has already
settled; dispatched early it waits on every unfinished producer, and its batches become repeated resubmissions that consume its own
budget without advancing delivery.

Open the wiring gate only when all three hold: every producer the check reads has published the exported contract the assembly uses,
each producer's own suite passes, and the composition entry point exposes the read ports the wiring evidence needs. Before that the
assignment is **not started**, not waiting: no live coordination file, no partial batch accepted, and not counted as outstanding work
in progress reports.

An acceptance check must be readable from a port that already exists. When a check needs a missing port, record it as a contract gap
for the owning domain in the contract stage instead of letting the wiring role wait or build its own scaffolding.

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
escalate to the user yourself. A domain that called `ask_followup_question` or `qna_respond` has not asked anything: the item
stays open, record it with `--kind violation`, and re-dispatch only after that domain acknowledges.

Three rules hold for every participant. Write them once here and enforce them from both ends.

1. **No turn-end question from a domain.** Questions go through the bus, never to the user.
2. **No turn-end exit from a domain without `dismiss`.** Only `bus may-finish` exiting 0 permits `attempt_completion`. `release` settles an
   item or batch while keeping the domain alive for follow-up assignments; only `dismiss` ends the domain task. A domain that ended its turn
   without a recorded `dismiss` delivered nothing you can accept; a summary, a silence, or a self-declared completion is not a delivery.
   **Only the coordinator authorizes `completed`.** A domain must not write `completed` or `archived` into its Task record, `progress.md`,
   `goals.yaml`, or `status.yml`, and must not claim the work is done, delivered, or complete. Read `release`, green suites, finished
   checklists and domain summaries as evidence, then close the Task yourself once the acceptance and verification records agree. Treat a
   domain that declared its own completion as an open item: record `--kind violation` and re-dispatch after acknowledgement.
3. **Automatic compaction is never a reason to stop.** Context usage never justifies stopping, narrowing the approved scope,
   skipping verification, lowering acceptance, or declaring completion. Compaction hands off context; it is not a stop signal.
   After it, re-read the current step's records and the actual files, then continue. When the window runs high, shrink the read
   scope per step so compaction interleaves between steps. Do not ask for reports to free context, and do not treat a completed
   checklist as a finished objective. A domain reporting "context is high" owes you its next evidence run, not a release.
4. **Every participant runs a resident listener, the coordinator included.** Start `bus-daemon.mjs --as <role>` through
   Dline background mode (`execute_command` with `background: true`, `timeout: 0`) and keep it alive for the whole assignment. `bus wait` is a
   foreground block for one approval or one completion, not a substitute for a listener: without the daemon a peer's message sits
   unread until the next poll, and `presence` reports that role as not listening. Prove it with `bus presence`; `stopped`, `stale`
   and `never started` all count as absent. A role leaves the listener down only after its task is dismissed.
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
$BUS waiting
$BUS answer --to P01 --item P01-14 --rev 2 --body "<the decision the domain asked for>"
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
5. Record the disposition, item ID, revision and basis in decision history. Verify that the domain has saved its delivery facts in progress, then notify it in your section.
6. Read the domain's acknowledgement of that disposition. Record its receipt in history before pruning your entry. The domain can then prune its reply. An outstanding receipt keeps the item open.
7. Release the Task explicitly when the assignment meets its gate. Item acceptance and Task release each need their own evidence. A gate needs a
   check that fails when the delivered obligation is absent; a green suite that cannot distinguish the missing obligation is not a gate. State
   the remaining limitation in the release instead of implying the withheld stage was verified.

On resumption, reconcile the current revision, receipts and evidence with actual work. A partial history or progress update leaves the item live until the missing write succeeds.
Before publishing, check both limits. Replace detail with progress references and prune confirmed items. If open items alone fill the file, prioritize them with the domain before issuing more work.

Keep the coordination file short and put evidence in the domain's progress file. When a progress file approaches a megabyte, have the domain continue in a numbered `-CONTINUE` file instead of appending to it; a failed save is a storage-limit symptom, not a claimed write, so require a read-back before recording the entry as published.

## Review incoming work

Read the domain's receipt. Inspect the named source region, the caller that consumes it, and the smallest existing business scenario that exercises the claim. Attribute a reported run to its author: an evidence message must name a run id, and that run's log is the record you read.

Re-run the decisive check yourself under the same wrapper, so both sides hold reproducible runs and neither is a paraphrase:

```bash
node .agents/skills/coordinating-domain-tasks/scripts/bounded-run.mjs --bus <bus> \
  --label "accept P06 W-01" --timeout 280 -- npx vitest run <scoped path>
```

Run `bounded-run.mjs` via `execute_command` with `background: false`, `synchronous: true`, and `timeout` at least `--timeout + 60` seconds (`>= 340` for `--timeout 280`) so Dline does not hand off at its 10s default background threshold. The wrapper ceiling is 300s and cannot be raised. Split a run that needs longer into scoped batches and require a run id per batch; an unbounded run truncates its own output and leaves no evidence. On timeout the wrapper kills the process tree and returns 124, so a killed run is never mistaken for a failure of the code under test.

Use the requested review cadence. For a 20-minute cadence, compare with the previous receipt and report the substantive delta, open acceptance item and remaining effective work per domain. `bus status --all` answers who owes the next message per item, which is what makes waiting time visible; report time waiting for review, delivery or authorization separately from effective work. After a restart or a context loss, `bus resume --as coordinator` restores open items, the next actor and recent messages, so do not reconstruct state from prose.

## Wait without ending your turn

Two mechanisms, two different jobs. Picking the wrong one loses either your turn or your reachability. In Dline, `execute_command` belongs to `LANE_FOREGROUND_TERMINAL` (run sequentially, never batched in parallel) and hands off after 10s unless `synchronous: true` is set, while background daemons hit the default timeout unless `timeout: 0` is passed.

| Need | Command | Cost / `execute_command` flags |
|---|---|---|
| Receive the next domain message | `$BUS wait --as coordinator --reason "await domain replies"` | Foreground with `background: false`, `synchronous: true`, `timeout: 0`. Each domain has its own cursor. |
| Reviewing, re-running checks, or preparing the next assignment while domains work | `bus-daemon.mjs --bus <bus> --as coordinator` | Background (`background: true`, `timeout: 0`); appends to a file; the turn stays free. |

```bash
$BUS wait --as coordinator --reason "await domain replies"
$BUS deny-work --to P01 --item P01-14 --rev 2 --reply-to <request-seq> --body "The adapter is outside this assignment."
```

`--reason` is required and a blank one is refused. A wait is a claim on somebody else's attention: `waiting since 6m`
tells a peer nothing it can act on, while `needs P03's verdict on P03-18` tells the coordinator exactly what to answer.
`bus waiting` prints that reason under each blocked role.

Answer `question` with `answer`, `request-authorization` with `allow-work` or `deny-work`, and `request-review` with `accept-review` or `request-changes`. Include the original item, revision, request sequence (`--reply-to`) and an actionable reply body. These decisions apply within the user's existing authorization. Escalate scope changes through the user interaction. Send the decision through a foreground or background command and check the committed sequence number.

Between waits you usually have real work: reviewing a receipt, re-running a decisive check, preparing the next assignment. Do not burn that time in `wait`. Start the daemon once and read the stream between steps:

```bash
DAEMON=".agents/skills/coordinating-domain-tasks/scripts/bus-daemon.mjs"
# Submit ONCE through execute_command with background: true AND timeout: 0. Never spawn it yourself
# (no Start-Process / Start-Job / nohup / &): Dline background mode owns the process,
# so it survives command handoff (timeout: 0 avoids default timeout termination) and stops via
# stream/<role>.stop or kill_command(function_id).
node $DAEMON --bus <bus> --as coordinator --interval 1000

# Prove a listener exists rather than trusting a claim. Exit 0 means every role asked for
# is `running` and recently updated; exit 4 means at least one is stopped, stale, or absent.
node .agents/skills/coordinating-domain-tasks/scripts/bus.mjs --bus <bus> presence [--as <role>]

$BUS current --as coordinator  # prints the current message file in full: kind, channel, from->to, item, body
$BUS inbox --as coordinator    # same view; kept as the older name for reading your mail
```

A domain that reports "I am on the bus" without a `presence` pass has only written prose: the status file
is the fact, and `stopped` / `stale` / `dead` / `never started` all mean no listener is running. `stale` is a
live pid that has not updated recently; `dead` is a status file whose pid no longer exists. Treat `dead` as
absent even when the file's `state` still says `running`: the file outlives the process, so only asking the
operating system can tell the two apart.

### Point-to-point is targeted; a batch state goes to the group

A message on a channel is addressed. A finding reported to you is not automatically a finding for five other domains, so
sending it to them individually would be noise. A *state* change is different: when a peer finishes, the item it owed closes,
or a contract moves, every domain waiting on that fact needs it, and it otherwise travels only on the peer's own channel,
where nobody else listens.

Do not solve that with a board everyone polls, and do not hand-write a summary into five files. Forward the original:

```bash
$BUS relay --group ws106 --channel P03 --seq 33 --note "P03-18 closed; P06 can stop waiting"
```

`relay` copies the original message whole, keeps its `channel#seq` as `refs`, and posts it to the group channel every listener
already watches, so the peer's own words survive and any later reader can go back to the source. Decision authority stays
with you: you decide what the batch needs to know, and the group channel is the delivery route.

`presence` answers whether a listener is alive; it does not answer whether that listener is blocked on you. For that:

```bash
$BUS waiting   # role, how long it has been blocked, what it waits for
```

A domain entering `wait` posts its reason to its channel. Read outstanding waits with `$BUS waiting --pending`, including after a restart. The resident listener records a reminder for the waiting domain every ten minutes. `current` brings the body into an active model turn. A parked TURN-END interaction requires host or user resumption.

Only the coordinator may end another role's wait:

```bash
$BUS unwait --as coordinator --to P03 --reason "I am answering P03-18 myself; stop blocking"
$BUS unwait --as P05 --reason "my own wait no longer applies"   # a domain may end only its own
```

`unwait` records a cancellation with its reason. The domain receives exit 6 and can act on the new direction. The original engineering decision still needs the appropriate typed reply.
Polling a channel until your own timeout is the wrong substitute: it cannot distinguish "still thinking" from "blocked on a reply",
and it is how a blocked domain went unnoticed while the coordinator waited on a silent channel.

The coordinator form watches every channel and tags each message with its `channel`; a domain form watches its own channel plus every
group channel. The daemon appends not-yet-emitted messages in `seq` order to `stream/<role>.md`, whole and with line breaks intact;
that current-message file keeps the newest messages and moves the oldest ones, still whole, into `stream/<role>.history.jsonl`. It
resumes from `stream/<role>.cursor` so a restart does not replay, and watches `stream/<role>.stop` (or `kill_command(function_id)`) as its stop signal.

The cursor is **per channel**, and that distinction is not cosmetic. Each channel numbers its own messages from 1, so one shared
counter is wrong as soon as a role watches two channels: a domain already at `P03#32` would compare a `group#3` broadcast against
32 and skip it forever, which is exactly how a completion notice silently never arrived. A channel first seen while the daemon
starts is read from its head, because that history was delivered before the listener existed; a channel created later starts at 0,
because its first messages are new. Both cases are recorded in the same file, so a restart neither replays nor swallows. Every
directive and reply still travels out through `$BUS`, so a domain never "hears" a decision the bus cannot show.

**The CLI is how anyone reads the bus; `stream/<role>.md` is the readable copy and `stream/<role>.history.jsonl` the archive underneath.**
`bus wait`, `bus current` and `bus status` print the message itself, so a participant never has to decode a file before it can act, and
`bus/<channel>.jsonl` stays the append-only channel record behind all of it. Point readers at the command, not the file: one that needs a
parsing step before it learns what it was told will eventually skip the step, and a domain that silently stops decoding looks exactly like a
domain with nothing to do. Reading acknowledges nothing and nothing is deleted — messages leave the current file only by moving into the
archive, and `--all` replays that archive after the current messages.

`--once` drains what is already there and exits, which is the right call when you only need to catch up after a restart.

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

Accept a domain when its original caller and required failure or recovery path have adequate evidence. Distinguish a published answer, acknowledgement, domain acceptance and integrated acceptance. Keep the agreed execution discipline active until explicit release.

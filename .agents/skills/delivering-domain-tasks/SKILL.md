---
name: delivering-domain-tasks
description: Guides a feature domain Task delivering an assigned change in a coordinator-led workstream. Use when implementing, verifying or reporting production code inside owned regions alongside other active domain Tasks. Do not use for a test-only wiring assignment; load integrating-across-domains for that.
---

# Delivering a domain Task

Start with the assigned user journey. Find the production caller, the contract it consumes and the region you own. State what the caller should observe at success and at the relevant failure or recovery boundary.

## Implement inside the assignment

- Follow the approved dependency direction. Consume a shared contract through its existing port. Keep provider, storage or UI details with the module that owns them. Wire concrete dependencies at the designated integration point. Prefer names that identify the operation and the resource involved.
- Keep each change cohesive. If a needed edit belongs to another domain, identify the producer, consumer and required observable result in your receipt to the coordinator. Continue independent work within your assigned regions. Apply the same rule to fixtures, formatters and generated files.

## Hold the three rules of continuous execution

These are not style preferences; they reflect Dline's Task loop and `[TURN-END]` mechanics. A spawned peer Task has no human attending its tab:

1. **Never ask the user or call any `[TURN-END]` tool while active.** You have no channel to the user. All six `[TURN-END]` tools
   (`ask_followup_question`, `qna_respond`, `make_plan`, `generate_report`, `new_task`, and premature `attempt_completion`) end Dline's
   automatic tool loop and park your Task indefinitely. Emitting plain prose with no tool call also stalls the loop. Ask the coordinator
   with `bus ask`, keep working on everything independent of the answer, and read the reply when `bus wait` returns. If you surface a brief
   in-turn update in your own stream, use `working_respond` or `phase_report` followed immediately by an actual work or `$BUS` tool (never
   consecutively, never with a question, and never as a substitute for `$BUS`). Calling any `[TURN-END]` tool prematurely is recorded as
   `--kind violation`, and the item stays open.
2. **Never end your turn before `dismiss`.** Only `bus may-finish --as <channel>` exiting 0 permits `attempt_completion` (and ONLY as the sole
   final tool call in a response after completing any `focus_chain` TODO list and stopping your daemon via `<bus>/stream/<channel>.stop` or
   `kill_command`). A completed `focus_chain` tracks local steps only — per Dline's completion contract it never means your domain task is
   done. Likewise, `release` settles an item or batch while keeping your Task alive for further assignments; only a `dismiss` record plus zero
   open items clears `may-finish`. Without a recorded dismiss you keep going: implement, verify, report evidence, wait.
   Never mark the assignment finished yourself. Do not write `completed` or `archived` into your Task record, `progress.md`, `goals.yaml`, or
   `status.yml`, and do not describe the work as done, delivered, or complete in a receipt. `completed` is a coordinator decision taken after
   reviewing evidence: `release`, a green suite, a finished checklist, and your own summary are evidence offered to the coordinator, never
   authorization to close the Task. A self-declared completion is recorded as `--kind violation`.
3. **Automatic compaction is never a reason to stop.** Context usage never justifies stopping, narrowing the approved scope, skipping
   verification, lowering acceptance, or declaring completion. Compaction hands off context rather than ending the work; after it, run
   `$BUS resume --as <channel>` and `$BUS current --as <channel>`, re-read the current step's records and actual files, then continue.
   When context exceeds 85% (or < 50K tokens remain), shrink read scope per step and avoid launching new `use_subagent` / `use_subagents`
   research workers (keep subagents strictly for bounded internal read-only tasks; never register them on the bus).

## Stay on the bus throughout the assignment

Every report, execution update and coordination request goes through the bus to your coordinator. Direct point-to-point traffic to a peer is
allowed only when the coordinator has explicitly permitted that exchange; without that permission a peer message is a protocol breach you
must not send. Never ask the user, never report by ending your turn, and never substitute chat prose for a bus record.

Every message you send goes through the script. A receipt written as chat prose is not a receipt: it has no `seq`, the coordinator cannot
count it, and `may-finish` will still refuse you.

```bash
BUS="node .agents/skills/coordinating-domain-tasks/scripts/bus.mjs --bus <bus>"

$BUS resume   --as P01                                   # after a context loss: reopen your state
$BUS ack      --as P01 --item P01-14 --rev 2 --body "started; reading the port"
$BUS ask      --as P01 --item P01-14 --rev 2 --body "needs the provider port name"
$BUS evidence --as P01 --item P01-14 --rev 2 --run r-0012 --body "<one finding, coverage and gaps>"
$BUS may-finish --as P01
```

Each verb is one protocol move and takes the identity your role implies: `ack`/`ask`/`evidence`/`notstarted` carry `--as` and land in your
single bidirectional channel `<channel>.jsonl` alongside coordinator directives, while `answer`/`verdict`/`release`/`dismiss` address a
channel with `--to`. `ack` and `evidence` need `--item` and `--rev`; `evidence` also needs `--run`, because a conclusion without a recorded
run is not evidence. `verdict` and `dismiss` belong to the coordinator, not to you.

### Stay reachable while you work

**Always keep one independent background listener running for your role.** This includes implementation, review, idle periods, `release`, recovery and every foreground wait. It receives your private channel and all groups, including corrections and new proposals while you wait. A foreground `wait` never starts, replaces, pauses or stops that listener.

1. At startup and recovery check `$BUS presence --as P01`. Reuse a healthy daemon. Start a missing one as below and retain its `function_id`; do not duplicate a live PID. Check `current` between steps, when background output changes and before and after each wait. Act on coordinator corrections promptly.
2. Only when blocked, **also** run `$BUS wait --as P01 --after <request-seq> --reply-to <request-seq> --reason "<what you need>"` in a separate foreground command (`background: false`, `synchronous: true`, `timeout: 0`). For idle standby use `--after <last-handled-private-seq>` without `--reply-to`.
3. `wait` checks the resident listener before and throughout the wait. Exit 4 means delivery is unavailable, not a decision. Restore the daemon, verify `presence`, read `current`, then resume the original unresolved request using the same sequence. `probe` is a bounded diagnostic, not a standby mode.

Use `ask` for information, `request-authorization` for a scoped engineering decision, and `request-review` for feedback. Send the item, revision and body. The send may run in the foreground or background. Use its committed sequence number for `--reply-to` when waiting. For example, `deny-work` carries the coordinator's reason and completes that request. User and tool approvals still use Dline's normal approval flow.

The channel records your wait reason. Ten-minute reminders and unrelated traffic neither end nor extend a foreground `wait`. The bus returns exit 3 after 25 minutes even with command `timeout: 0`. Read `current`, act on new instructions, then resume the same unresolved wait with the original sequence, reply filter and reason if still blocked. Expiry does not cancel the request or stop the listener. Do not repost the request or send keepalives. `--timeout` applies only to `probe`.

Only the coordinator may end your wait from outside. You may end your own:

```bash
$BUS unwait --as P01 --reason "the port name arrived; no longer blocked"
```

`--to <role>` for anyone but yourself is refused with exit 2 — releasing a peer's wait would take their message away. When the
coordinator ends yours, `wait` returns exit 6. Read `current` and the reason, acknowledge the new direction and keep the daemon running. An interruption or unrelated message cannot authorize work or settle a pending review.

```bash
BUS_DIR="<bus>"
DAEMON=".agents/skills/coordinating-domain-tasks/scripts/bus-daemon.mjs"

# Submit this ONCE through execute_command with background: true AND timeout: 0. Never spawn it
# yourself (no Start-Process, no Start-Job, no nohup, no `&`). Dline background mode is the
# resident owner (timeout: 0 prevents default command timeout cleanup); execute_command runs on
# LANE_FOREGROUND_TERMINAL, so never batch it with another execute_command call.
node $DAEMON --bus $BUS_DIR --as P01 --interval 1000

# Require a fresh heartbeat and live PID, not a waiting marker.
node .agents/skills/coordinating-domain-tasks/scripts/bus.mjs --bus $BUS_DIR presence --as P01
# Require exit 0 and "P01: listening pid=...". Resolve a stale live process before restarting.

# whatever you were asked to prove, then read what arrived — through the CLI
$BUS current --as P01        # prints each delivered message in full: kind, from->to, item, body
                             # (`inbox` is the same view under its older name)
```

The daemon decides nothing and does not end your turn: it appends each not-yet-emitted message, whole and with its line breaks intact, to
`stream/<role>.md` in `seq` order and maintains `stream/<role>.status.json`. That is the current-message file: it holds the newest messages
and moves the oldest ones out, still whole, into `stream/<role>.history.jsonl`, so nothing is dropped and every read arrives complete. It
resumes from `stream/<role>.cursor`, so restarting it does not replay messages you already handled. It watches your channel and every group,
tagging each message with its `channel`, so a daemon started once covers both. Never use `--once` or an idle exit for residency. Stop only after `dismiss` and `may-finish` exit 0.

**Read messages through the CLI, not through the files.** `bus wait` and `bus current --as <role>` print the message itself — kind, sender,
item, and the whole body — so acting on it needs no parsing step. `stream/<role>.md` holds the same text on disk already formatted to read,
and `stream/<role>.history.jsonl` is the archive underneath; open either to check what the bus actually holds, never as the way you read your
mail, because a task that has to decode a file before it learns what it was told will eventually stop decoding it. `--all` replays the
archived messages after the current ones. Reading acknowledges nothing: messages leave the current file only by moving into the archive, and
the archive is never deleted.
Reading a message never replaces answering it: the reply still goes out through `$BUS`, and the bus is also the only store. Send
what a peer must act on through the bus and let `bus render` write the coordination view; never hand-write that view, never paste a
transcript into it, and never keep a parallel progress file that no peer received. The channel log is the delivery record, so a fact
recorded only by hand is a fact the coordinator cannot verify.

### Tell peers what they can rely on

Your own channel is between you and the coordinator. A peer domain cannot see it, so it cannot know that the port it needs already exists.
Publish that on the group instead of waiting to be asked:

```bash
$BUS progress --as P01 --group <group> --body "TemplateDeclarations fixed; host.services.prompts.text.render returns PUBLISHED_BODY"
$BUS groups                                   # what every peer has published
$BUS wait --as P01 --after <group-seq> --group <group> --for progress --reason "waiting for peer contract broadcast"
```

A broadcast is not an item move: it takes no `--item`, nobody owes a reply, and it never appears in your channel's open work. Use it for
what a peer must act on - a published contract, a renamed symbol, a defect you found in someone else's region - and keep detail in your
progress file. Read `groups` before you ask the coordinator something a peer has already published; that question is usually the slowest
way to learn a fact that is already on disk.

Use `current` between work steps, including when Dline shows new background output. Only the foreground tool result brings the message body into the active model turn. Once blocked, run `wait` with `background: false`, `synchronous: true`, `timeout: 0`. A parked TURN-END interaction requires host or user resumption.

Run any command that could exceed a minute through the wrapper with `background: false`, `synchronous: true`, and `timeout` at least
`--timeout + 60` seconds (`>= 340` for `--timeout 280`), so one run stays foreground-bound and produces one durable record:

```bash
node .agents/skills/coordinating-domain-tasks/scripts/bounded-run.mjs --bus <bus> \
  --label "<what this establishes>" --timeout 280 -- npx vitest run <scoped path>
```

The ceiling is 300s and cannot be raised. Split a long suite into scoped batches and cite a run id per batch in `bus evidence`. The wrapper
writes the full output to `runs/<id>.log` and returns only the summary and a tail, so cite the id instead of pasting a transcript, and on
timeout report 124 with the partial log rather than treating it as a failure of the code.

## Record a receipt the coordinator can verify

- Acknowledge the item ID and revision on the bus. For a blocker, name the required decision and the affected outcome. Continue independent work.
- Read the answer on that same item and acknowledge its revision. For a cross-domain dependency, confirm that your caller actually consumes the producer's delivery.
- In a `diagram-driven-v1` Workstream, report any renamed diagram symbol, moved module, or new cross-domain dependency in your receipt so the coordinator updates or verifies the owning `TASK-xxxx` diagram and Architecture Evidence instead of letting Stage 7 drift.
- Put evidence references and detail in your progress file; the bus message stays within one finding.

## Keep task bookkeeping out of the source tree

The memory bank is not committed, so a task identifier means nothing to anyone reading the repository. A probe named after an item, or a suite whose title carries `P03-09`, `W-03` or a bugfix number, is unreadable once the coordination record is gone.

- Put throwaway probes, scratch scripts and one-off reproduction harnesses under `tmp/`. That directory is not part of the product surface, and a probe there needs no cleanup agreement with anyone.
- Name a permanent test after the behaviour it proves, and title its suite the same way. `toolProjection` and `attemptChain` say what is exercised; `__probe-p03-09` says only which conversation produced it.
- Never write a task, item, revision, bugfix or workstream identifier into a file under `src/`, `webview-ui/src/` or any other shipped path. Cite the identifier on the bus and in your progress record instead, where it is meaningful.
- Delete a probe that has served its purpose. Once its finding lives in a real assertion or a receipt, the probe is stale scaffolding.

## Prove delivery

Use an existing business scenario through a real caller.

Verify the working directory, runner project, case collection and final exit. If a build stops before a later stage, report that stage as skipped. Put diagnostics in the authorized task log or tool feedback. For cold recovery, distinguish a reused in-memory instance from a new instance using durable state. For physical cancellation, check the real resource's stop receipt.

## Correct or escalate

If an edit reached another owner's region, pause that edit and preserve the current work. Report the affected symbol, what changed, who wrote and assigned it, and the authority you can verify. Let the coordinator resolve the boundary before further changes there. A conflicting read or failed test warrants a focused diagnosis. Keep distinct observations separate until a causal path connects them.
If an acceptance check contradicts the source or an existing contract, cite the file and line and say which observed behavior the check cannot distinguish. Do not weaken production behavior to satisfy a check you believe is wrong, and do not implement a blocker you cannot trace to source. State the exact obligation instead, so the coordinator can withdraw or correct the item.

Name the code by its stable identity in every receipt and progress entry: file, class, exported function, method, constant or the quoted statement you changed. A line number describes one revision; the next commit moves it and a reader follows it into unrelated code, so record one only beside the symbol as read-only context. Cite the same way when you report a defect in someone else's region or ask about a check.

Keep changed regions, test results, failures and remaining work in the domain progress record. Put only the item ID, revision and evidence reference in the live reply.
On return for repair, acknowledge the current revision, address the named defect and resubmit the business result under the same ID.
Save delivery facts in progress. Acknowledge the coordinator's disposition in your section. Once history contains that receipt and the coordinator has retired the instruction, prune your reply.
Decision history holds settled decisions. Progress holds delivery evidence. Keep each live file within 400 physical lines and 200 Unicode characters per line, counting headings and blank lines.
Edit current replies in place. Re-read before editing either participant's shared file. If only review remains, use the foreground `bus wait` described above rather than ending the turn, and keep working until `bus may-finish` passes.

`waiting --pending` shows the outstanding wait reason even after a command interruption. The coordinator can also consume the original `waiting` message from the domain channel.

## Know what your release does not cover

Your acceptance covers the regions you own and the seams you consume. It never covers the assembled product: another role exercises the whole wiring,
and its verdict can overturn a green local suite. Report your delivery as region coverage, name the stage you did not run, and let the coordinator
record assembly separately. A published answer, your acknowledgement, the coordinator's item acceptance and the integrated acceptance are four
different states; do not describe an earlier one as a later one.

Do not take a wiring assignment described here. A test-only region proves connections rather than features, and it reports defects without repairing
them; that work has its own skill.

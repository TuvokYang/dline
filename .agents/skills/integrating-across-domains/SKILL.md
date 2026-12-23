---
name: integrating-across-domains
description: Proves that independently delivered domains actually connect at the composition root, by writing cross-domain wiring and integration tests in its own region. Use when each domain passes its own suite but no test exercises the assembled path, or a workstream needs one owner for whole-wiring proof. Do not use for a single domain's unit tests or for changing production code.
---

# Integrating across domains

Separate per-domain suites prove each region in isolation. They do not prove that the assembled product connects producers to consumers.
Own that second question: the wiring between delivered regions, exercised from the real composition root.

You are not a sixth feature domain. You write tests in your own region, report defects without fixing them, and let the coordinator
route each defect to the owner of the affected region.

## Confirm the gate before you start

This role exists to prove connections between regions that are already delivered. You are not the first batch: a connection cannot be
asserted while its producer is still changing the contract underneath it, and starting early turns every batch into a resubmission
against a moving target.

Before writing a test, confirm all three: each producer you read has published the exported contract the assembly uses, that
producer's own suite passes, and the composition entry exposes the read port you need. If any is missing, record it once and go back
to waiting:

```bash
$BUS notstarted --to <channel> --as <channel> --item W-06 --rev 1 --needs "P01:SubagentDomainAccess.read"
```

`notstarted` is a message addressed to `coordinator` on your single bidirectional channel `<channel>.jsonl`, not an exit. It tells the
coordinator which producer and port to settle. **Background delivery is mandatory for every role, including while blocked.**

- Keep exactly one `node .agents/skills/coordinating-domain-tasks/scripts/bus-daemon.mjs --bus <bus> --as <ch>` running (`background: true`, `timeout: 0`) during work, idle periods, review, `release`, recovery and all foreground waits. Reuse a healthy listener. Never use `--once` or idle exit for residency.
- Only when blocked, separately run `$BUS wait --as <ch> --after <seq> --reply-to <seq> --reason "waiting for gate decision"` (`background: false`, `synchronous: true`, `timeout: 0`). It does not replace or stop the listener. Read `current` before and after waits and between batches for private and group corrections.
- A foreground `wait` returns exit 3 after 25 minutes. Read `current`, handle any work, then resume the same unresolved wait with its original sequence and filters if still blocked. Keep the listener running; do not repost the request or send keepalives.
- On exit 4 restore background delivery, verify `presence`, read `current` and resume the original unresolved request. On exit 6 read the redirection and respond. None of these exits grants permission or settles the request. `probe` is diagnostic only.

Prove your daemon is listening before moving on: `node .agents/skills/coordinating-domain-tasks/scripts/bus.mjs --bus <bus> presence --as <ch>` must exit 0 with `listening`. Record the `function_id` returned by `execute_command` so you can terminate it with `kill_command` if needed (normally stop it cleanly via `<bus>/stream/<ch>.stop` after `dismiss`). Note that `execute_command` and `kill_command` share Dline's `LANE_FOREGROUND_TERMINAL`, so do not batch multiple `execute_command` calls in parallel.

Use `request-review` for feedback and `request-authorization` for a decision within the assigned scope. The coordinator replies to the request sequence and includes the reason. Keep the resident listener running throughout the assignment:
it only makes "did the gate open" a command away, so you can keep working and run `$BUS current --as <ch>` between steps. Do not build a harness
to compensate, do not accept a partial scope, and do not spend effort on checks whose observable does not exist yet.

Read delivered messages with `$BUS current` (`$BUS inbox` is the same view under its older name); it prints each one in full and with its line
breaks. `stream/<ch>.md` holds those messages on disk already formatted to read, keeps the newest few, and moves the older ones whole into
`stream/<ch>.history.jsonl` — the archive is never deleted, and `--all` replays it. Those files are the copy behind the command, not the
interface.

Every receipt you send - `notstarted`, `ack`, `evidence`, `ask` - goes through the script. Prose in your reply is not a message: it has no
`seq`, so the coordinator cannot count it and `may-finish` still refuses you.

Prefer a port the assembly already exposes over one you reconstruct. A value you compute yourself - by re-running a producer's
internal function, by calling a factory the entry point already called, or by asserting that two derived values are equal - is not
evidence about the wiring: cutting the connection leaves it unchanged. When no port can observe the behavior, report that gap rather
than substituting a derived value.

## Work in a region that cannot collide

Your assignment names one directory that no feature domain owns. Create tests there and read everything else.
Do not modify production code, another domain's tests, shared fixtures or generated output — a defect you can see is evidence, not permission.

## Start at the composition root

Begin every test at the entry point that assembles real implementations, and keep the seam you verify real.
Replace the surrounding system with controlled data if you must, never the connection under test.

Prefer the deepest entry point that is actually reachable today. When an outer entry is not yet mounted, say so in the receipt instead of
inventing a harness for it, and never describe a composition-root result as user-visible behavior.

## Make each test able to fail

A wiring test earns its place only when cutting the wire turns it red. For every criterion, record which seam you broke, what the broken form
observes, and why that observation differs from the correct one.

A test that only asserts "no error thrown" or "the object is not empty" proves assembly ran, not that it is connected. Pair each positive path with
a negative control that differs only in the connection: give the consumer an empty or absent input and require the distinct result that only a
real connection prevents.

Cite the seam by symbol: the file, then the class, exported function, method, constant or statement you cut, and quote the statement when it is
short. A line number records one revision and moves on the first unrelated edit, so it belongs beside the symbol as read-only context and never as
the anchor that identifies the code.

Use the oracle that production actually executes. A function with no production caller can prove the primitive it computes, not the assembled
behavior; select the accessor and the decision the live path consumes.

## Report defects, do not branch out

Keep the four facts in your receipt: the region and symbol involved, the expected and observed value, the seam you cut, and why the correct
implementation differs.

A red test whose cause belongs to another region stays red. Do not relax an assertion, add tolerance, skip the case, or route around the defect to
get a green suite. State the defect and continue with independent criteria; the coordinator decides ownership and authorization.

## Communicate through the assignment channel

```bash
BUS="node .agents/skills/coordinating-domain-tasks/scripts/bus.mjs --bus <bus>"
$BUS resume  --as <channel>
$BUS ack      --as <channel> --item W-01 --rev 2 --body "started; reading the declared ports"
$BUS evidence --as <channel> --item W-01 --rev 2 --run r-0012 --body "<criterion, cut, observed>"
$BUS ask      --as <channel> --item W-01 --rev 2 --body "..."
$BUS wait     --as <channel> --after <question-seq> --reply-to <question-seq> --reason "waiting for coordinator answer"
```

Report after each criterion rather than batching everything to the end, so the coordinator can dispatch work while you continue. Keep detailed runs
in your progress record and put only the criterion ID, revision and a run id in the bus message.

The same three rules bind you under Dline's `[TURN-END]` contract, and for this role the second one matters most because a gate you cannot pass looks like a reason to leave:

1. **Never ask the user.** You have no channel to the user; ask the coordinator with `bus ask`. Never call `ask_followup_question`, `qna_respond`, `make_plan`, `generate_report`, or `new_task` (all are `[TURN-END]` tools that end your Task loop).
2. **Never end your turn before `dismiss`.** Do not output plain prose without a tool call and do not call any `[TURN-END]` tool (`attempt_completion`, `ask_followup_question`, `qna_respond`, `make_plan`, `generate_report`, `new_task`) early. Report mid-turn progress with `working_respond` / `phase_report` + `bus evidence`; `focus_chain` (`todo_list`) tracks steps and does not permit finishing. Only `bus may-finish --as <channel>` exiting 0 permits the sole final `attempt_completion`: a `release` settles a batch while keeping your role alive for re-verification; only `dismiss` plus zero open items clears `may-finish`, after which you write `<bus>/stream/<channel>.stop` (or stop the daemon with `kill_command(function_id)`) and stand down. Reporting `notstarted` is a message on the bus and then you keep waiting; it is not an exit.
3. **Automatic compaction is never a reason to stop.** Context usage never justifies stopping, narrowing the approved scope, skipping verification,
   lowering acceptance, or declaring completion. After compaction, re-read the current criterion's records and the actual ports, then continue.

Run every suite through the bound wrapper via `execute_command` (`LANE_FOREGROUND_TERMINAL`, `background: false`, `synchronous: true`, `timeout >= 340` — always at least `--timeout + 60` so Dline does not hand off after 10s) so one run is one record, and cite the id instead of pasting output:

```bash
node .agents/skills/coordinating-domain-tasks/scripts/bounded-run.mjs --bus <bus> \
  --label "cut W-01" --timeout 280 -- npx vitest run <your region>
```

## Keep task bookkeeping out of the source tree

The memory bank is not committed, so an item or workstream identifier means nothing to a reader of the repository. A wiring file may prove a real
connection and still be unreadable if its name or suite title is a task number.

- Put scratch probes and one-off reproduction harnesses under `tmp/`. The wiring suite you deliver stays named after the seam it cuts, not after the
  conversation that requested it.
- Keep criterion, revision and workstream identifiers on the bus and in your progress record. Never write them into a file under `src/`,
  `webview-ui/src/` or any other shipped path.
- Delete a probe once its finding lives in a real assertion or a receipt. A leftover `__probe-*` file is scaffolding, not coverage.

## Terminate on evidence, not on effort

You are done with a criterion when its cut-the-wire proof is recorded and its result is reproducible. You are done with the assignment when
`bus may-finish --as <channel>` exits 0, which requires the coordinator's `dismiss` and no open item (then stop your daemon via
`stream/<channel>.stop`). Until then, remain available for repair and re-verification. When a criterion is withdrawn as incorrect, record the
withdrawal rather than quietly dropping the case, and never end a turn to signal that you are waiting.

---
name: coordinate-domain-delivery
description: Use when several independent domain Tasks share a delivery goal and a coordinator must assign ownership, resolve cross-domain blockers, and verify the combined behavior at the production entry point.
---

# Coordinate domain delivery

Use this procedure when the user delegates one outcome across several independently running Tasks. Load
`coordinating-domain-tasks` for the coordinator, `delivering-domain-tasks` for each feature domain, and
`integrating-across-domains` for a role that only proves the assembled wiring.

All coordination goes through the bus, so state survives a context loss and a wait does not end a turn:

```bash
BUS="node .agents/skills/coordinating-domain-tasks/scripts/bus.mjs --bus <workstream>/parallel/bus"
RUN="node .agents/skills/coordinating-domain-tasks/scripts/bounded-run.mjs --bus <workstream>/parallel/bus"
DAEMON="node .agents/skills/coordinating-domain-tasks/scripts/bus-daemon.mjs --bus <workstream>/parallel/bus"
```

Every message in both directions is one of these script calls. A receipt, a question or a verdict written as prose has no `seq`: the other side
cannot count it, `may-finish` still refuses the sender, and the coordination file will never show it. When you find a participant reporting in
chat, that is the protocol defect to correct first.

1. **Establish the delivery boundary.** Read the user's latest instruction, the workstream contract, active assignments, current workspace and
   integration authority. Identify the real entry point, preserved behavior and evidence required for acceptance. On resumption run
   `$BUS resume --as coordinator`: it prints open items, which participant owes the next message, and recent messages, so state is restored from
   the channel rather than from prose. Reconcile existing workers, receipts and local changes before dispatching anything.

2. **Prepare the assignments, and stage them.** For each independently deliverable outcome, identify its owner, allowed write regions, read-only
   dependencies, produced contract, real consumer and expected verification. Name the consumer by its class or exported function, and each shared
   contract by its type or module, so the assignment still identifies the same code after either side is edited.

   **Never dispatch the wiring role alongside the feature domains.** A wiring check asserts a contract its owner has already settled, so starting
   it early makes it wait on every unfinished producer and turns each batch into a resubmission against a moving target.

   - **Contracts.** Each feature domain publishes the exported contract the assembly reads and its own suite passes. No wiring role yet.
   - **Assembly readiness.** The composition entry point exists and exposes the read ports the wiring evidence needs.
   - **Wiring.** Only now create the role. It reads ports, writes checks in a region no feature domain owns, and reports defects.
     Before this gate the assignment is "not started", not "waiting": no live channel, no partial batch, not counted as outstanding work.
   - **Integrated verdict.** Your own verdict on the assembled behavior, separate from both the domain suite and the wiring proof.

   An acceptance check must be readable from a port that already exists. A check that needs a missing port is a contract gap for the owning domain
   in the first stage, not a reason for the wiring role to wait or to build its own scaffolding.

   **Classify every rejected wiring batch before replying**, and act only on that class: (a) the check picked the wrong observable - fix it in the
   wiring region; (b) the check derived its own value or read something other than a port - test hygiene, also a wiring-region fix; (c) a real
   producer defect - return it to the owning domain under an item ID. Classes (a) and (b) never consume a feature domain's time, and a batch
   rejected for them is not evidence that the domain failed. When one class recurs, replace iterative resubmission with an explicit written
   contract for that check.

3. **Open one channel per domain Task.** Create it with the first assignment instead of a blank file:

   ```bash
   $BUS post --to P01 --kind assign --item P01-14 --rev 1 --body "<the required outcome>" --refs "COORD-P01.md#13:05"
   ```

   The channel is the fact source; `COORD-<ch>.md` and `bus/<ch>.md` are projections the bus rewrites. `$BUS render --channel P01` regenerates
   both, appends closed items to `archive/COORD-P01-history.md` behind a cursor, and reports any over-long line by number. Write only in the
   coordinator section, which is generated; never hand-edit it, and never edit the domain's `## 领域回复` section.

   Hold only what is still open. The live file stays within 400 physical lines and 200 Unicode characters per line, and one bus message stays
   within 40000 characters. Anything longer than a command line can carry, which is near 32k on Windows, goes through `--body-file <path>`.

   Targeted traffic stays point-to-point; a batch-wide state goes to the group. When one domain finishing is a fact its peers need, forward
   the original instead of letting each of them poll or infer it:

   ```bash
   $BUS relay --group <group> --channel P03 --seq 33 --note "P03-18 closed; P06 can stop waiting"
   ```

   `relay` quotes the original whole and keeps `channel#seq` as `refs`, so the peer's own words survive and a later reader can return to
   the source. A board everyone polls is the wrong shape: it adds a summary nobody owns and a refresh step nobody performs.

4. **Resolve each live item.** Publish the item ID, revision, owner, outcome and acceptance check. Require acknowledgement for each revised
   instruction and keep the ID through repair and review. Return defects to the owner under that ID, addressed to the class, function or statement
   that must change, and record the rejection class with `--reject a|b|c`.

   Verify evidence by re-running the decisive check yourself under the same wrapper, so both sides hold reproducible runs:

   ```bash
   $RUN --label "accept P01 gate" --timeout 280 -- npx vitest run <scoped path>
   ```

   The ceiling is 300s and cannot be raised. Split a longer run into scoped batches and require a run id per batch; a bounded run's log is the
   record, so neither side pastes transcripts. On timeout the wrapper kills the process tree and returns 124, which is not a failure of the code.

5. **Wait in the foreground, or watch in the background.** Both keep the turn alive; they answer different questions:

   ```bash
   $BUS wait --as coordinator --after <seq> --for ack,question,evidence --timeout 240 --heartbeat 15
   $DAEMON --as coordinator --interval 1000        # Dline background mode; press on with review and checks
   $BUS presence --as coordinator                   # exit 0 only if a listener is really running
   $BUS current --as coordinator                    # what arrived, each message printed in full
```

   Start the daemon through `execute_command` with `background: true` and leave it alone. Never spawn it yourself
   (`Start-Process`, `Start-Job`, `nohup`, `&`): Dline background mode owns the process, keeps it alive across command
   handoffs, and keeps it cancellable by `function_id`. Every role that claims to be on the bus must pass
   `presence --as <role>`; `stopped`, `stale` or `never started` means prose, not a listener.

   Use `wait` when nothing can move until a message arrives: a blocked question, a verdict you owe, a gate that must open before the next
   assignment. Use the daemon when you have work to do and only need to notice arrivals: reviewing a receipt, re-running a decisive check,
   preparing the next batch. Starting the daemon once and reading its stream between steps beats relaunching `wait` after every reply.

   `wait` must run synchronously in the foreground with the tool timeout at least 60s above `--timeout`; backgrounding it destroys the blocking
   property. Exit 0 prints the message that woke you; exit 3 means nothing arrived and the turn is still alive, so advance other work and wait
   again. `--after <seq>` resumes from the last message you read, so a message posted before your wait started is not lost.

   The daemon decides nothing and sends nothing. It appends each not-yet-emitted message, whole and with its line breaks, into
   `stream/<role>.md` in `seq` order, resuming from `stream/.cursor` so a restart does not replay, and maintains
   `stream/<role>.status.json` with role, state, pid, `lastSeq` and `emitted`. That current-message file keeps the newest messages and moves
   the older ones, still whole, into `stream/<role>.history.jsonl`, so nothing is dropped. It watches the role's own channel plus every group,
   tagging each message with its `channel`. Stop it with `stream/<role>.stop` or `--once` to drain and exit.

6. **Broadcast what several domains must act on.** A channel is between you and one domain, so a fact that changes three domains' work needs
   three messages and lets each one proceed on a different assumption. Publish it once to the group instead:

   ```bash
   $BUS progress --as coordinator --group <group> --body "templates.request now returns {choices}; drop the local shim"
   $BUS groups                                                        # what everyone has published
   ```

   A broadcast takes no `--item` and creates no owed reply: it is a fact, not an assignment. Keep the assignment that makes a domain act on
   it in that domain's channel, and keep detail in the progress file. Read `groups` before answering a domain - its question is often already
   answered by a peer, and relaying that is faster than re-deriving it.

6. **Hold the three rules from both ends.** You are the only participant that speaks to the user, so a domain asks with `$BUS ask` and you answer
   with `--kind answer` or escalate yourself. Record a domain that called a turn-end question or ended its turn without release as
   `--kind violation` and keep the item open; a summary, a silence, or a self-declared completion is not a delivery. Automatic compaction is never
   a reason to stop, narrow the approved scope, skip verification, lower acceptance, or declare completion - for you or for a domain.

7. **Correct drift.** For an unsupported claim, record the exact evidence and correction. For a write outside the assignment, pause the affected
   region, identify the writer and dispatch authority, and preserve the current changes. Resume that region when the responsible owner and
   permitted action are clear, and continue independent work during the decision. When a domain challenges an acceptance check or reports a blocker
   caused by your own assumption, re-derive it from source first; withdraw a wrong check by its ID and state the corrected obligation.

8. **Accept, integrate and release.** Check the delivered behavior, recovery and named failures against each original assignment, using existing
   business scenarios and recording the runner's actual result. Keep three acceptances separate: the domain's own checkout, the wiring role's
   assembled proof, and your integrated verdict. A green domain suite never substitutes for the assembled check, and the assembled check never
   covers a stage that was not mounted.

   ```bash
   $BUS release --to P01 --item P01-14 --body "item accepted; r-0031 green, r-0032 cut red"
   $BUS release --to P01 --body "channel released; Stage5 mounting not covered"
   $BUS may-finish --as coordinator
   ```

   Item-scoped release closes one item; a release with no `--item` releases the channel, and `may-finish` needs both that release and no open item.
   Release a participant only on a check that fails when its obligation is absent, and state what remains unverified rather than implying the whole
   outcome was proven. Report the integrated result, evidence and outstanding limitations to the user. Git writes, deployment and publication
   follow their own authorization.

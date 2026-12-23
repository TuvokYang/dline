---
name: verify-architecture-diagrams
description: Verify Workstream black boxes, Task refinements, expanded dependencies, code evidence and coverage with Dline's TypeScript architecture library. Use before implementation and acceptance, not to design diagrams.
---

# Verify Architecture Diagrams

The Dline library in `src/packages/architecture-verifier` owns all rules. This Skill is a typed consumer, not a standalone copy. Follow `designing-workstream-diagrams` for syntax, `diagram-driven-task` for design and `executing-diagram-task` for delivery. Do not install dependencies, change a target or import its code to run a check.

## Build and run

Run at repository root with the installed compiler. Stop on compilation failure; never use stale output.

```bash
npx --no-install tsc -b .agents/skills/verify-architecture-diagrams
node .agents/skills/verify-architecture-diagrams/dist/verify.js --workstream .memory-bank/workstreams/<WS> --stage design --strict --json
```

A workspace with the separate Memory Bank driver can instead build `npx --no-install tsc -b .memory-bank/architecture` and invoke `node .memory-bank/architecture/dist/verify.js` with the same arguments. The tracked Skill driver works without the ignored Memory Bank driver. Both import the public library, never raw scripts. Run library regressions after building the Skill with `node --test "src/packages/architecture-verifier/scripts/tests/*.test.mjs"` in an isolated temporary directory environment.

## Select the contract

The first nonempty body line after the Workstream H1 selects the mode. Missing means not applicable; unknown means unsupported; malformed or duplicate markers are tooling errors. Do not claim a check happened from a zero exit alone.

- `Architecture-Mode: diagram-driven-v2`: Workstream `spec.md` owns boxes, exact ports, labels and ACs. Task `spec.md` owns internal members, bindings, delegations and actual outgoing relationships. Task plan is never a fallback. The Task Graph in Workstream plan controls delivery; goals own write permissions and checks; progress records outcomes. No duplicate evidence ledger.
- `Architecture-Mode: diagram-driven-v1`: omit `--stage` and `--strict`. Retain layered Workstream spec and Task plan diagrams. Inspect structure vs flow, B1 declared refinement, B2 task fit, B3 cross-task reachability, gates and bounded code conformity. Inferred anchors and missing refinement remain review items. `%% refined:` and `%% artifact:` use multiline `%%+` fields as in the design skill. Existing valid v1 designs need no migration.

## v2 gates in order

Use aggregate `--scope all` (default) with `--strict --json` and the named stage. Diagnostic scopes never certify delivery. Do not disable mutation self-test for delivery.

1. `--stage design`: freeze responsibilities, unique state owners, lifetimes, exact nominal port contracts and top-level DAG. Unexpanded internals are still pending, not required at this point. A design PASS is not an implementation pass.
2. `--stage refinement`: after adding Task specs, inspect `--scope task:<id>`, `box:<id>` or `refinement:<box>` without strict mode. Check ownership, every required delegation, direction, type, name, duties, private paths and local cycles. Inspect `expanded` and `cross-task` and run the aggregate. All available refinements participate; unknown peers never imply connectivity. Resolve conflicts before building. Deferred future Tasks remain pending; record the unverified obligations, never report a partial aggregate as passed.
3. `--stage implementation`: inspect `code-conformance`, then aggregate. Verify exact declarations, import binding use per region, static calls, instance assembly, reads/writes, event registration/delivery/disposal, RPC declaration, generation, registration, target consumption and release. The last items often require separate evidence. Run the consumer tests and break the real connection, not a different feature. Inspect the actual injection path and lifecycle. Do not bypass graph violations with tests.
4. `--stage acceptance`: after reliable Task evidence, run the full aggregate. Require coverage for every box, port, delegation, required edge, code binding, behavior and AC, and inspect changed regions against permissions. The latest matching VER record must satisfy its required result and explain its claim. Check actual output; the verifier cannot judge prose or run tests. Never remove obligations to improve coverage.

## Read the result

- Exit 2 is a tool or invocation error and outranks design findings. Exit 1 is a violation, unverified requirement or unmet strict gate. Exit 0 may still be `incomplete`. Record `verdict`, `stageGate`, coverage, counts, `evidence.selfTest`, exit and diagnostics unchanged. Only a complete aggregate acceptance can be `conformant`; a stage PASS answers that stage only. A skipped self-test is diagnostic. A zero denominator is not applicable, not 100%.
- `views.expanded` connects delegated endpoints with parent and Task locations. `folded` is computed from actual Task crossings, not copied top edges. Compare `matched`, `missing`, `extra` and `unknown`. Look for return paths via private members; a fact or type edge cannot authorize a runtime import. Local scopes include shared inputs to detect external return paths; check the reported owner before assigning a defect.
- `--scope metrics` reports distinct module Ca/Ce, instability, dependency and impact sets, depth, ports used and internal/external edges. Compare raw groups and business groups without declared infrastructure; review isolated functions, shared state, bridges and mixed responsibilities. Metrics are risk signals, not thresholds, class LCOM scores or a verdict on design quality.
- E0 design, E1 exact declaration, E2 authorized dependency, E3 static wiring, E4 observed consumer behavior, E5 the same test detecting a broken edge or equivalent fault. Never equate a recorded check, import or static call with runtime delivery. Critical identity, lifecycle and security paths need E5. Keep machine and behavioral evidence separate.
- v2 source inspection is bounded to explicitly bound files and exact regions. It does not execute target code. Dynamic imports, ambiguous/shadowed symbols, indirect calls, language gaps, truncated scans, generated transports and unresolved aliases may prevent proof. Record each affected symbol/edge and limitation, inspect the real producer, receiver, composition, order and cancellation, and attach focused test evidence separately. Manual verification may establish a claim unless machine-only proof was required; it does not change the machine verdict. Stop affected delivery if the claim is still unresolved.

Do not weaken a finding, exclude a business dependency, turn a command into a fact, or edit status to obtain a pass. Fix reproducible verifier defects only when authorized, with discriminating regression tests. Recheck affected scopes and aggregate after changes.

---
name: designing-workstream-diagrams
description: Design a diagram-driven Workstream and Task specs with black-box contracts, single writers, exact port delegation and internal functional groups. Use before implementation or when revising architecture.
---

# Designing Workstream Diagrams

Use `diagram-driven-task` for the lifecycle and `verify-architecture-diagrams` for checks. Design from current entry points and the approved behavior. Never change another owner's mode, migrate history or infer permission from a diagram.

## 1. Freeze the external design first

Use `Architecture-Mode: diagram-driven-v2` as the first nonempty body line after the Workstream H1. The Workstream `spec.md` owns responsibilities, authority, public ports, effects, lifetime, error/cancellation/release obligations and acceptance bullets (`- WS-123/AC-01: ...`). Do not require classes, private methods or internal storage layout here. Explain hot paths, reversal, replacement, handoff, recovery and integration as applicable. A new writer, public dependency, lifetime, interface or obligation requires independent review and explicit approval. Preserve approved semantics during internal refactors.

The Workstream `plan.md` owns the Task Graph, dependencies and integration sequence. A Task owns one or more coherent boxes. Delivery prerequisites are not necessarily runtime call directions. `goals.yaml` owns acceptance references, write boundaries, reads, products and required verification. Neither reads nor writes grant imports. Do not create a second YAML topology.

Example Workstream excerpt:

Arrow labels are normative: `calls`, `reads`, `result`.

```mermaid
flowchart LR
%% id: public-contract
%% kind: structure
%% box: Client owner=TASK-12301 scope=view responsibility=Presentation
%% box: Store owner=TASK-12302 scope=workspace responsibility=Lookup writes=Entries
%% ports: Client completeness=complete
%% ports: Store completeness=complete
%% port: Client.read mode=requires type=Lookup.v1 required=true
%% port: Store.read mode=provides type=Lookup.v1 required=true
%% edge-ports: from=Client to=Store style=solid label=calls from_port=read to_port=read
Client -->|calls| Store
```

Use stable, case-sensitive ASCII ids with digits, underscores and hyphens. Declare an id once; reuse it in later views. Use `owner=external` only for genuine outside dependencies. Partial inventories leave completeness unverified. Nominal types include the version. A dependency binds `requires` to `provides` over a solid edge. Data binds `out` to `in`. Every crossing decorates one existing arrow by exact endpoints, style and label. Use distinct labels for parallel edges. Include all structure labels in the normative sentence in backticks. `holds` checks simple request/task/view/workspace/process lifetimes; review other scopes and release conditions explicitly. Use subgraphs only for lifetime, not grouping.

Solid edges are dependencies; a dotted `fact`, `result`, `status`, `returns`, `observes` or `reports` never grants control or imports. Pure type dependencies use label `type` and proof kind `type`. Draw protocols separately with unique `%% id:` and `%% kind: flow`; each loop must have a solid exit. Keep structure acyclic. An exceptional exact structure SCC needs `%% cycle: allowed nodes=A|B owner=TASK-12301 reason="..."` at its owning view; this never waives unrelated, expanded or source cycles.

## 2. Refine the owning Task only after top-level review

The Task's `spec.md` owns its diagrams and bindings. One structure view expands one parent. Give each member a direct parent, cluster related capabilities and name the actual state writer. Select an external box by its public id only. The caller draws the crossing exactly once, using its delegated source and the target's public port. The receiver declares its own delegation, not another incoming crossing.

Client Task example:

```mermaid
flowchart LR
%% id: client-detail
%% kind: structure
%% expands: Client
%% member: List owner=Client capability=Browse
%% port: List.read mode=requires type=Lookup.v1 required=true
%% delegates: Client.read to=List.read
%% bind: List path=src/list.ts symbol=show
%% edge-ports: from=List to=Store style=solid label=calls from_port=read to_port=read
List -->|calls| Store
```

Store Task example:

```mermaid
flowchart LR
%% id: store-detail
%% kind: structure
%% expands: Store
%% member: Query owner=Store capability=Lookup shares=Entries
%% member: Index owner=Store capability=Lookup writes=Entries shares=Entries
%% port: Query.read mode=provides type=Lookup.v1 required=true
%% delegates: Store.read to=Query.read
%% bind: Query path=src/store.ts symbol=query
%% bind: Index path=src/store.ts symbol=lookup
Query -->|reads| Index
```

- Port names, directions, nominal types and required flags survive delegation, even for same-type ports. Private calls need no public ports. `local-only` cannot hide a path. Do not use private ids that shadow boxes. Optional `capability`, `resource` and `shares` identify actual shared responsibilities. `role=infrastructure` excludes only that helper from the business cohesion view, never from dependency checks.
- Bind members by exact repository-relative file and function, class or `Class.method`. `symbol=*` denotes an entire file, not proof of a particular callee. Keep ambiguous or dynamic relationships explicitly unverified. Use `%% proof: calls from=List to=Store kind=call level=E4 check=VER-TASK-12301-READ obligations=cancel|release` on the exact arrow when required; preserve the public obligations on the Task crossing. Supported kinds: `call`, `construct`, `write`, `type`, `direct_import`, `injected_port`, `composition`, `callback`, `event`, `rpc`. Reference optional `contract` and `assembly` members by `Box/Member`; RPC adds `service` and `method`. Complex delivery generally requires manual proof.
- E5 requires both `check=VER-...` and `fault=VER-...` on the Task proof, with distinct required verification ids. The fault check records that the same behavioral oracle detected disconnection, not that a failed product test was acceptable.
- `plan.md` describes implementation and tests, never a parallel graph. Specify the public input, the real consumer observation and the same test with only this connection disabled. `progress.md` records actual observations, failure cases and remaining limits. Do not mark a task complete to enable a check.

## 3. Verify and evolve

Follow `verify-architecture-diagrams`: first the top contract, then local and expanded checks after every refinement, then source and behavior. Reopen the owning contract when integration exposes a new dependency. Never alter correct code just to satisfy an unsupported parser.

## Existing v1 objects

Keep `Architecture-Mode: diagram-driven-v1` and existing L0–L5 views (authority, control, hot path, handoff, recovery, integration). Use `%% layer:`, `%% id:`, `%% kind:`, `%% answers:` and explicit `%% refines:`. Only v1 reads Task diagrams from `plan.md`. Use `%% refined: Node` followed by `%%+ value: true` and `%% artifact: Node` followed by separate `%%+ role: declaration`, `%%+ path: src/example.ts`, `%%+ symbol: Example` lines. Bind aliases with `%% concept:`. Keep legacy semantics; do not add an evidence YAML block or silently opt in to v2.

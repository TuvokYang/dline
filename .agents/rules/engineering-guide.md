# Dline Engineering Guide

This file records high-signal project conventions that are easy to miss and expensive to rediscover. Add guidance only when it cannot be learned quickly from nearby code, tests, or an existing specialized rule.

Rules describe project architecture and conventions. Skills teach concrete work techniques. Workflows organize long implementation and operational sequences. Engineering methods below are recommendations to adapt to the task; authorization, data protection, truthful results and explicit format contracts retain their stated requirements.

## File editing

- Modify existing files with `replace_in_file`; use `write_to_file` only for new files.
- Re-read a file before retrying a failed replacement or when the environment reports a recent modification.
- Combine independent search/replace blocks for one file when that keeps the change atomic and reviewable.
- Preserve unrelated and unknown workspace changes. Do not use formatting or bulk replacement to absorb another task's work.

## Source file size

- A hand-written source file should stay within 2,000 physical lines; extract a real responsibility when needed.
- Do not split a file merely because it is large while its responsibilities, change reasons, and dependency direction remain coherent. When a file approaches the limit, extract stable responsibilities or dependency boundaries rather than creating arbitrary forwarding fragments.
- Generated code, machine-managed lockfiles and snapshots, and fixture data are not hand-written source files and must not be split solely to satisfy this limit.

## Naming

- Prefer at most four words for file and type names, and three for functions, methods, variables, parameters, fields and constants. Preserve clarity and established public names.
- Names must identify the concrete subject and responsibility or action. A reader should be able to tell what the component does and how it differs from neighboring components.
- Name the behavior, value, or resource in domain terms. Reserve `Contract`, `Facade`, and `Owner` for roles they distinguish precisely. Prefer `RoundPromptBuilder` and `TaskProcessAssembly`. Use `ToolExecution` when `Opening` merely repeats the surrounding lifecycle context, and `ReviewerTaskService` when the role is the service for reviewer tasks.
- Use directory, module, namespace, enclosing-type, and local-scope context to avoid repeating information. Preserve the meaning needed to identify a responsibility and distinguish its consumers.
- Name functions and methods for their action, and variables for their subject or meaning. Use clear predicates such as `is`, `has`, and `can` for booleans.
- Count words at camelCase, PascalCase, and separator boundaries. Established acronyms such as API, HTTP, UI, and MCP count as one word. Prefixes and suffixes such as `get`, `create`, `is`, `Options`, `Result`, and `Handler` count toward the limit; split constants at underscores.
- For file names, count the business stem after removing the extension and conventional test, spec, stories, module, or locale suffixes. Business and test-scenario qualifiers remain part of the count.
- Use established domain terms and abbreviations. Do not invent abbreviations, join words, change capitalization, or remove necessary meaning to evade the limits.
- Resolve overlong names by removing repeated context and choosing a more precise name. When a name combines independent responsibilities, review and separate those responsibilities.

## Searching ignored directories

`search_files` runs through ripgrep, which honours `.gitignore` plus the scan
rules compiled by `IgnoreController`. `node_modules`, `dist`, `build`, `out` and
`tmp` are in the built-in floor (`src/core/ignore/IgnoreController.ts`), so a
search rooted above them returns nothing from inside them.

Naming such a path directly is treated as a deliberate descent: pruning bounds
discovery cost, and a caller that already narrowed the walk has bounded it. The
result then says the path is normally pruned, so an empty search cannot be
misread as "the symbol does not exist".

An `.agentignore` restriction is a permission, not a cost decision, and is never
lifted this way. `search_files` refuses those paths and says so; do not reach for
the terminal to work around it.

`list_files` sets `gitignore: false` and applies only the IgnoreController rules,
and `read_file` does not filter at all. When a search of a dependency returns
zero, confirm with `read_file` before concluding the content is absent.

## Start from real entry points

Before editing, inspect the owning implementation, tests, generated contracts, and package scripts. Common navigation rules:

- core API providers: `src/core/api/providers/`;
- model catalog: `src/core/model-registry/`;
- task lifecycle: `src/core/task/` and `src/core/task/runtime/`;
- Webview: `webview-ui/src/`;
- host adapters: `src/hosts/`;
- Proto definitions: `proto/dline/`;
- generated code: `src/shared/proto/`, `src/generated/`, and generated Webview clients;
- prompt profiles/tools: `src/core/prompts/profiles/` and `src/core/prompts/tools/`;
- storage: `src/shared/storage/` and `src/core/storage/`.

Check `package.json` before choosing a verification command. Current primary scripts include `check-types`, `lint`, `format`, `test:smoke`, `test:run`, `test:e2e:work`, `protos`, `package`, and `vsix`.

## Error-handling boundaries

- Prefer one outer error boundary that can recover, translate the public failure or terminate the operation; internal calls should propagate errors. An inner catch is appropriate for a concrete recovery or rollback duty that the caller cannot perform.
- Promise rejection handling should follow the same ownership. Address the original defect rather than layering wrappers, repeated logging or silent defaults.
- Prefer `finally` for cleanup, preserve cancellation and handle real I/O failures at their owning boundary.

## Defensive code boundaries

- Prefer precise interfaces and state unions. Validate untrusted input at ingress, then consume those guarantees internally; handle real cancellation, permission, identity and concurrency conditions where they belong.
- Correct the owning type or producer when a contract is broken. Avoid repeated validation, casts, empty defaults, stale data and branches for excluded states.

## Cohesion and proportional changes

- Changes should stay within the owning module's responsibility and dependency direction, keeping cross-layer branches and unrelated work out of coordinators.
- Local refactoring is recommended when it resolves an actual obstruction, duplication or mixed responsibility. A simple feature should use the existing structure; avoid adding layers or rewriting surrounding modules for it.
- Follow the real path and relevant acceptance criteria. Further investigation or verification should be driven by new evidence.
- User updates should state the outcome, actions, observed results and next step directly. Describe concrete failures and their impact concisely; omit preventive disclaimers and repeated negative assurances.

| Concern | Do | Do not |
| --- | --- | --- |
| Failure | Translate a storage error once at the request boundary; use `finally` to release resources. | Catch in every helper or return `[]` after failure. |
| Types | Parse unknown input into a state union, then handle its declared variants. | Recheck a validated number in every callee or cast away a missing branch. |
| Structure | Separate pricing from payment when those duties are mixed. | Add a service hierarchy or rewrite the module for one new field. |

## Spec design: do not evade defects with defensive programming

A spec should express the real behavior and fix the owning cause. Avoid invented invariants that lead to filtering, feature disabling or stale-data substitution; keep the failure local to the affected operation.

**Example:** a navigator needs message-index jumps and per-interval tool counts, not strictly increasing timestamps. Declaring timestamp disorder a permanent error that hides the navigator is a contract defect; filtering points or showing an old snapshot only conceals it. Fix timestamp publication independently, aggregate every index interval, and let a missing target end only that click—not disable other points or stop updates.

## Test and verification contracts

- Organize tests by module or business boundary, not by source file. Do not mechanically create one unit-test file for each implementation file; exercise the module's observable contract across its collaborating components.
- Write unit tests only at module or feature boundaries. Exercise collaborating components through the module or feature entry point and assert the observable outcome. Tests targeting a single implementation file and repeated isolated tests of one function are prohibited. Delete existing single-file suites directly, without migrating their cases or assertions.
- Prefer tests that detect a plausible behavior, boundary, failure or recovery defect. Choose coverage by risk rather than file counts or completion records.

- Tests assert observable results against an independent oracle: inputs, parsed structure, ordering, state transitions or side effects. Each case must distinguish a plausible incorrect implementation.
- `expect(text).toContain("implementation-owned prose")`, copied labels/endpoints, tag presence and string snapshots alone do not establish behavior. Exact tokens belong in tests when a parser, protocol, compatibility or accessibility consumer depends on them; exercise that consumer.
- Assigning the same source value to both sides, deriving expected and actual through the same implementation, or returning a mock value and only asserting that value is not an independent test.
- In a relevant touched scope, prefer observable invariants over implementation-text assertions. Caller-visible text consumed as a protocol or compatibility contract remains useful to test.
- Generated snapshots record intentional aggregate output; regenerate them with repository commands and pair them with focused semantic checks.

### Growing and pruning the suite

- Add a case when it catches a credible regression that existing cases would miss. Extend an existing scenario when it already reaches the right state. Use the lowest layer that can observe the failure. For a small feature or requirement change that needs real VS Code coverage, default to a focused test in `src/test/e2e/dev/`. Add to Functional only when a lasting, release-critical or shared host regression warrants the cost; keep Daily Work for essential end-to-end journeys. Keep changes within agreed suite-size and runtime budgets, and account for added cases or launches.
- Review individual cases and parameter rows in the affected area. Remove self-confirming probes and duplicated coverage once the surviving scenario has the same guarantee. Move any unique assertion into an appropriate scenario and verify that scenario before removing the old entry. Preserve distinct failure, permission, security, recovery, persistence, protocol, timing, and release boundaries. Keep independent cases visible to the runner. Measure reductions with normal collection, including existing skips, and file isolation.
- Keep Vitest dependencies local to the tested boundary. Prefer direct or type-only imports where applicable. If a suite already substitutes a heavy dependency, isolate it in that suite and keep real integration coverage at the owning layer. For suite-wide performance work, compare complete collection totals and command wall time at the same worker cap.

### Functional E2E sessions

- Drive real user interactions and assert their observable results. Locate a control by role and accessible name within its owning surface, or by a stable semantic test ID. Do not anchor an action to another component's markup, sibling order, or styling.
- Use `folderE2e` and its `folderHost` for compatible Functional cases. Keep independent regressions visible to Playwright; use named steps within one scenario, not a mega-test to share startup. Keep one worker per directory and parallelize separate directory runs with separate run IDs.
- Preserve real restarts, multiple windows or instances, `isolateOsHome`, and fresh profiles when they are part of the contract. Use a dedicated `e2e` launch for required pre-launch data, incompatible launch options, or a documented isolation exception; record the case and reason in the directory's English README. Use bounded `closeElectronHost` in `finally` for manually owned processes.
- Keep new-host launch and initial extension/Webview readiness separate from the 10-second Functional business response budget. Real restart readiness is still startup; reopening the sidebar in an already-initialized window is not. Include startup in batch wall time.
- Between tasks sharing a host, use the real Close Task action and wait for a ready composer. Before reading a closed-task baseline or rewriting its stores, wait for `waitForTaskRelease`: a detached UI does not mean storage is closed. Check requests, terminal mock dispositions, and side effects before resetting fixtures.
- When reuse stalls, diagnose the preceding case's state handoff and the first action that is not ready before assuming a dedicated launch is necessary. Keep observable waits, meaningful negative windows, retries under test, and behavior assertions intact. Measure launches and wall time under comparable conditions, including whether caches were warm. Wall time is diagnostic, not a local or CI pass/fail threshold.

Load `use-vitest` for execution/snapshot methods and `use-e2e` for host integration and diagnostics.

E2E evidence must match the changed boundary. Full Functional runs only for production validation or explicit investigation. Dev and pressure/soak are not routine CI/release gates. Follow `repository-and-release` for per-publisher VSIX evidence, `use-e2e` for tiers, build modes, the dist lock, isolation and diagnostics, and `e2e-validation` for the validation procedure. Preserve active locks and artifacts, and diagnose the first failed boundary before changing timeouts or broadening the run.

## Type checking and emission

`npm run check-types` checks the root project and `webview-ui/tsconfig.app.json` without emitting. Root tsconfig keeps `noEmit: true`; `scripts/build-tests.js` and `watch-tests` opt into output with `--noEmit false`. Production bundling uses esbuild through `npm run package`.

`tsc -b` is project-references build mode, not a no-output check. `npm --prefix webview-ui exec -- tsc -b` still runs from the original process directory: npm --prefix changes package resolution, not cwd. For an explicitly scoped check, pass `--noEmit -p <config-path>`; select a different execution directory with workdirectory.

## Protobuf and ProtoBus

Dline uses Protobuf across application/Webview services, host bridges, and retained standalone transports. Sources live under `proto/dline/` with `dline...` namespaces and imports rooted under `dline/`. Webview RPC is generated ProtoBus envelopes over VS Code `postMessage`, not a network gRPC socket.

- Proto (or the owning state-key generator for generated Settings/Secrets) is authoritative. Never hand-edit generated projections; fix their source or generator.
- Field numbers retain their meaning. Never reuse or renumber a field for another purpose; reserve removed numbers/names when compatibility requires it. Define presence/default, errors/cancellation, and old-consumer behavior explicitly.
- Generated service/method registration owns RPC wiring. Do not add parallel registries or ad-hoc messages where an RPC owns the interaction. Keep transport DTOs at the boundary and convert to domain/runtime values.
- A generated field is not automatically part of persistence, validation, Controller projection, or UI/CLI defaults; both conversion directions and the real round trip must agree.

Load `changing-protobuf-contracts` for schema, generation, handler/client, compatibility and verification methods with complete examples. A separate workflow is not required for an ordinary protocol edit.

## Providers and ModelRegistry

Model metadata authority remains in ModelRegistry, not a deleted static provider JSON catalog. Load `add-new-provider` for implementation techniques and model-source/plan changes; load `integrate-new-provider` for a new provider's long cross-layer integration workflow.

Responses API support is driven by API format and provider capabilities. Do not add an `isNextGenModelProvider()` branch or model-family prompt variant.

## UI internationalization

Load `implement-i18n` when adding UI translations, typed messages or language-reactive rendering. Model-visible text remains under `prompt-engineering.md`.

Webview Chinese resource filenames use `zh_CN.ts` or `.zh_CN.ts`; runtime language tags and preference values remain `zh-CN`. Settings fields reuse `ProfileForm`/`ProfileField`: one form-owned field gap, consistent label/value typography, and margin-free, unclamped help text. Check actual Toolkit typography and narrow/wide geometry in the browser rather than relying on class assertions; do not change global chat paragraph styles to fix a settings field.

## Prompt and tool changes

Follow `prompt-engineering` for model-visible contracts and canonical/i18n ownership. Load `reviewing-prompt-contracts` for review techniques, `add-new-tool` for implementation skills, and `integrate-new-tool` for the complete long integration workflow.

## Capabilities metadata

Skills and workflows are advertised from YAML frontmatter. Both name and a non-empty, task-specific description are required; workflow names match their .md filenames and skill names match their directories. Parser fallbacks are not authoring defaults. Load `write-workflow` for metadata examples and workflow authoring techniques.

Standard advertises enabled capabilities with their loaders. Lite omits the skill catalog and load_skill/load_workflow tools; explicit skill/workflow slash injection remains a separate user entry point. Supporting references are read explicitly.

## State and storage keys

Follow `storage` for owner, scope and authority before adding persistent state; load `changing-persistent-state` for mutation, migration and durability techniques. Keys, repositories and UI/Proto round trips must use their owning contracts rather than direct ExtensionContext persistence or ad-hoc files.

## Configuration editing without snapback

- Drive text inputs, selects, checkboxes and switches from the current draft or pending intent. Keep the last confirmed value separate. A background refresh, normalization response or older save acknowledgement must not reset a newer edit, selection, focus or cursor position.
- Capture the actual value from the user event. Save the changed field or list member, identified by stable record and field identities; do not infer the edit by comparing a stale full form with a newer server snapshot. Apply the edit to the latest state under the owning repository's transaction. Reordering must not rewrite record values, and editing must not recreate a concurrently deleted record.
- Resolve pending edits by request generation or revision. On a failed or unconfirmed save, show the failure and preserve the draft for retry, or explicitly reconcile to a fresh confirmed value. A transport timeout alone does not prove the write was rejected; read back before undoing it or retrying a non-idempotent change.
- Verify the value while a read is delayed, after the save settles, and after reload. When multiple windows can edit the same store, force one older snapshot to arrive after a newer write and prove unrelated edits survive on disk. Cover rapid reversals and rejected writes where the control permits them. A click handler or an optimistic render alone is not persistence evidence.

## Loading, cancellation, and recovery UI

A UI row that shows running state must also define cancelled, interrupted, failed, restored, and completed projections. Prefer canonical Task phase, persisted interaction/activity state, and causal identities over heuristics based only on whether a message is last.

When streaming work is cancelled, close owned resources and persist the terminal state. Tests should cover cancellation before first output, during streaming, after durable tool result, and after restart when applicable.

## Networking

Follow `network`. Extension/core code must not introduce global `fetch`, an unconfigured Axios client, or a third-party SDK transport that bypasses proxy support and provider-attempt observability.

## Documentation language

- User conversation uses Chinese unless explicitly changed.
- `.agents` files use English.
- `docs/` changes require Chinese and English deliverables for the same scope.
- Root README files follow their established bilingual pair; the changelog current bodies and the per-language history files have the distinct ownership below.

## Documentation after development

When a development task is complete, load `writing-documentation` before editing documentation, including the current changelog bodies and What's New files.

- Update documentation only for behavior the task actually changed. Leave unrelated pages, released sections, and files that do not describe the change untouched.
- Documentation includes everything under `docs/`, the maintained `CHANGELOG.md` (Chinese) and `docs/changelog/CHANGELOG_en.md` (English) current bodies, and `docs/whats-new/WHATS_NEW.md` / `WHATS_NEW_en.md`. Do not invent a generated compatibility index or duplicate changelog body.
- A change with no user-noticeable capability needs no What's New entry, even when it is a fix worth recording in the changelog.
- What's New is version-scoped: the dialog appears only when the shown version differs from the last acknowledged one, so a build that does not change the version does not show it again. Never invent a section to force it to appear.

### What's New and changelog content

`CHANGELOG.md` (Chinese) and `docs/changelog/CHANGELOG_en.md` (English) are the current changelog bodies themselves, not generated pages or indexes that concatenate versions. Each holds exactly one bilingual section with the same name: `## [Unreleased]` while changes are in development, replaced by the single exact version section once that version is frozen and matches `package.json`.

The current body records changes by category with one concise sentence per entry. Explicit append requires `--version <X.Y.Z>`, archives that frozen version into `docs/changelog/history.zh-CN.md` and `docs/changelog/history.en.md` (one file per language, never a per-version directory) and leaves current unchanged; `Unreleased` is never archived. Append the older exact current before replacing it, or verify cumulative `Unreleased` and rename that one section to the frozen candidate. Synchronize package/lock and both What's New editions, then run `npm run changelog:check`; no index needs refreshing and check/build never write. Identical existing bilingual history is a no-op; conflicts and unknown partial state are refused. Two history replacements are not a cross-file transaction: inspect leftover guard/temp first; only identical partial publication of the same current version with otherwise paired history may resume. Follow `repository-and-release` and `dev-version-bump` for the source contract and procedure.

`docs/whats-new/WHATS_NEW.md` (Chinese) and `docs/whats-new/WHATS_NEW_en.md` (English default) are independently selected highlights. The dialog renders the active language edition. Packaged changelog navigation uses the selected maintenance source at a fixed tag or commit, not a `dist/docs` path: `English | 中文`, with only the other language linked. Removing the online suffix does not add an offline reader or guarantee that an unpushed ref is reachable.

- Each changelog entry states what changed in one concise sentence.
- One entry per change; unrelated changes stay separate.
- Within each Chinese/English pair, keep the entries equivalent and in the same order.

What's New carries at most five entries per version, each within 128 characters counting the bold lead-in, and only these three kinds: a feature the user can notice, a stability improvement, or a fix users hit. A change shipped by an earlier release is not restated as new.

New work belongs in current's cumulative `Unreleased`, measured from the last verified production publication. Preparing a candidate or archiving it does not clear this record, advance that baseline or assign a publication date. After actual production is verified, maintain the record against what shipped while retaining later dev changes. Historical records preserve their version's content; published records are not rewritten as part of routine maintenance. What's New has no `Unreleased` top section: each real version bump gets independently curated, matching-version highlights in both languages.

The What's New file format is a build contract: a bare `## X.Y.Z` newest heading, one flat `- ` list with two-space continuations, and only `**bold**`, backtick code, and absolute `https://` links inline. Run the What's New test at `webview-ui/src/__tests__/vite-whats-new.test.ts` after editing either edition.

## Git and release work

Follow `repository-and-release`. Reusable instructions must not hard-code a remote alias, repository owner, or URL. Ordinary PRs come from independent branches into `dev`; only an integrated and verified `dev` candidate may be promoted to `main` and tagged for production.

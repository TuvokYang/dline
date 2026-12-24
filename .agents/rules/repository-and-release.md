# Repository, Branch, and Release Contract

This rule owns repository identity, branch roles, authorization, compatibility and release acceptance constraints. It does not duplicate execution procedures. Use `dev-version-bump` for development pre-release preparation on `dev` (and shared release-file writing rules), `release` for squashing `dev` onto `main` and finalizing production release files on `main`, `hotfix-release` for urgent-fix coordination, and `create-pull-request` for ordinary PR work. These operations have different goals and are not one combined workflow.

Reusable guidance must reference this contract rather than hard-code repository owners, remote aliases, URLs or personal branches.

## 1. Stable branch roles

Only these branch roles are stable:

- `dev`: the integration branch. Local development and authorized commits may occur directly on `dev`; the full integration gate still applies before production promotion.
- `main`: the production branch. Direct development is prohibited; it receives promoted release candidates after `dev` has passed the complete release gate. Direct commits are limited to release metadata finalization, release-fix commits (a targeted release-metadata correction, test-authoring fix, or small fix to the release candidate or its shipped release, verified locally under §7), and the triage fixes in §8. Never use `main` for new features, broad refactors, or work that needs the `dev` gate.
- Independent development branches: `feature/*`, `bugfix/*`, `docs/*`, `refactor/*`, `chore/*`, or another task-specific non-shared branch. They are recommended for isolation and mandatory when creating an ordinary PR.

A remote name is never a branch role. Names such as `origin`, `upstream`, or any custom alias are not trusted facts.

### Commit messages

Keep version numbers and versioned tag names out of every commit subject and body, including preparation, squash, merge and back-merge messages. Describe the actual changes. Review generated messages before committing; do not copy version headings, tags or versioned branch names into the message. Tags, manifests and release notes carry the version. The production squash subject follows §7.

## 2. Dynamic repository and remote discovery

Before proposing any Git or pull-request write, establish the current branch, working-tree changes, remote fetch/push URLs, upstream and tracking state. `create-pull-request` and `release` contain the operation-specific discovery commands.

Resolve the repository, remote, and destination in this order:

1. An explicit repository, remote, and ref in the user's current instruction.
2. The current branch's configured upstream, when it matches the intended hosting service.
3. Base repository, head repository, base ref, and head ref returned by the PR/MR platform.
4. In a fork flow, a writable fork remote owned by the current user or the PR head owner.

Stop and ask the user when:

- the current branch has no upstream;
- more than one remote may be writable;
- fetch and push URLs differ and the intent is unclear;
- the operation would write to a base repository, organization repository, or another user's fork;
- the target hosting service is ambiguous;
- a remote, tracking branch, push default, or repository configuration would need to be added or changed.

Never:

- trust a remote merely because it has a conventional name;
- push to the first remote found;
- hard-code a repository owner, URL, or remote alias in reusable instructions;
- mix GitHub PR and GitLab MR commands without an explicit target;
- silently add, rename, or replace a remote to make a command work.

## 3. Push preview and authorization

Before each remote write, show:

- the resolved target repository and push URL;
- source branch/ref and commit SHA;
- destination ref;
- whether this is a normal push, tag push, or forced update;
- the expected remote SHA for force-with-lease;
- commits that would leave the destination branch history.

Treat these as separate authorizations:

- commit;
- push the current development branch;
- force-with-lease;
- create a PR/MR;
- submit a review or reply;
- merge a PR/MR;
- push `dev`;
- squash/commit on `main`;
- push `main`;
- sync the release line from `main` into `dev` (back-merge);
- create a local tag;
- push a tag;
- publish a GitHub Release, Marketplace package, or other external state.

A user instruction may explicitly authorize several named operations; do not ask again for the same granted scope. A workflow, version bump, successful check or existing commit grants no additional operation. In particular, local tag creation does not authorize tag push, and neither authorizes an unrelated publication or override.

Never use unconditional `--force`. When history replacement is explicitly approved, refresh the remote SHA and bind an explicit `--force-with-lease` to that SHA.

### Local verification precedes every push

A shared branch is not a verification service. GitHub Actions reports whether a change works; it is never how a change is discovered to work. Verification is scoped to the change, not to the repository.

- Reproduce a failure locally and state a concrete cause before editing the code that owns it.
- Verify what the change touches: the tests of the fix plus the tests that cover behavior it can affect. A full-suite run is not a push requirement.
- Code that already passed its relevant verification does not need to be tested again in order to push it. Re-run only what the new edits can invalidate.
- After a reported failure or a red required check, run the fix's tests and the tests affected by it. Do not repeat untouched suites.
- Never push a commit whose relevant tests fail locally, and never push an unverified change in order to read what CI says.
- Never push successive speculative changes to a shared branch to narrow a guess. Diagnose with local reproduction, reading the code, or a throwaway branch that nobody else depends on.
- Diagnostic instrumentation counts as a change: it needs the same scoped verification and a stated question it answers.
- Disabling, skipping, or weakening a failing test to make a push green is prohibited. Report the failure instead.

The only exception is a change whose own effect can only be observed on a hosted runner, and its push preview must say which local check is impossible and what the run is expected to prove.

## 4. Worktrees and independent branches

- Every parallel worktree must use its own independent branch, never shared `dev` or `main`.
- The branch should express its purpose, such as `feature/<slug>` or `bugfix/<slug>`.
- Worktrees must not write the same branch or overlapping paths concurrently. Serialize the work or use the project's coordination mechanism.
- A commit inside an approved worktree does not authorize push, PR creation, merge, or worktree cleanup.
- Removing a worktree or branch, or rewriting shared history, requires separate authorization.

## 5. Ordinary development and pull requests

Development may proceed directly on `dev` or on an independent branch. Independent branches and worktrees are recommended when isolation, parallel work, review, or recovery benefits justify them.

Use `create-pull-request` for the ordered discovery, verification, preview and authorized writes. The PR contract is:

- The source/head of an ordinary PR must be an independent development branch.
- Direct work on `dev` is allowed, but if that work must be submitted as an ordinary PR it must first be placed on an independent source branch. `main` is never a development branch.
- Feature and bugfix branches must enter `dev`; they must not target `main` directly.
- Repository identity, base/head repositories, and base/head refs must come from platform metadata or explicit parameters.
- Fork PRs must keep the base and head repositories distinct and must never push a contributor branch to the base repository.
- Before PR creation, show title, body, repository, head, base, draft state, and verification evidence.

`dev -> main` is a release promotion, not an ordinary PR. If a platform represents promotion as a PR, the head is `dev`, the base is `main`, and the release gate applies.

## 6. Dev integration gate

After changes enter `dev`, run and record the checks required by the actual blast radius:

- TypeScript and generated-code checks;
- formatting and lint;
- Smoke and Vitest;
- applicable Webview, Storybook, or focused functional E2E tests;
- one final VSIX per registry publisher, each packaged before its own required E2E gate: one Linux work smoke, then each of four daily workflows on Linux, macOS and Windows against that exact artifact;
- full functional E2E only in production release validation or explicit investigation, and no dev-tier E2E in required CI or release gates;
- VSIX identity, content, and tested-artifact verification;
- version, lockfile, bilingual changelog, bilingual What's New, and manifest consistency when preparing a tagged `dev-vX.Y.Z` pre-release on `dev` (production release version files are finalized on `main` after squashing `dev`, not pre-bumped on `dev`).

Promotion may be proposed only when the integrated `dev` candidate's required checks pass, blockers are resolved, and the target commit is unambiguous. Passing tests on one feature branch is not equivalent to passing the integrated `dev` gate.

## 7. Promotion from dev to main

Promotion squashes a verified `dev` candidate onto `main` as `release: dev <short-dev-sha>`, never carrying the `dev` history, and then maintains a release line on `main`: the squash commit, optional release-fix commits, and the production tag. Use the verified candidate's abbreviated SHA to distinguish promotion attempts. Summarize the user-visible changes in the body under the commit-message rule in §1.

Promotion follows this order on `main`:

1. Squash the verified `dev` commit onto `main` (`git merge --squash <verified-dev-sha>`).
2. On `main` after the squash, finalize only the production release metadata files (`package.json`, `package-lock.json`, `CHANGELOG.md`, `docs/changelog/CHANGELOG_en.md`, `docs/changelog/history.zh-CN.md`, `docs/changelog/history.en.md`, `docs/whats-new/WHATS_NEW.md`, `docs/whats-new/WHATS_NEW_en.md`) for the target even-minor version `X.Y.Z`, strictly as the net delta against the preceding production release on `main` (`v<prev-X.Y.Z>`).
3. Verify that every file outside that release-metadata set is byte-identical to `<verified-dev-sha>`, and validate the finalized release metadata (`npm run changelog:check`, `vite-whats-new.test.ts`, and `npm run check-types`) before committing the `release: dev <short-dev-sha>` squash commit on `main`.
4. Commit release fixes directly on `main` when the release needs a small correction: a release-metadata correction, a test-authoring fix, or a targeted fix to the release candidate or the release just tagged. Verify each fix locally on `main` with the checks its change requires (focused tests, `check-types`, lint and format, and the release-metadata checks for metadata edits). Do not return to `dev`, push `dev`, and wait for `dev` CI just to validate a release fix. Keep the release's frozen version section in both changelogs and both What's New editions accurate for every user-visible fix. New features and any fix that needs the integrated `dev` gate still go through `dev`.
5. Create the production tag at the final verified `main` head after the release fixes, and not earlier. The tag does not wait for a `dev` sync: Main Tests binds the tag to the live `main` head, so finish release fixes first and do not push to `main` while that tag's Main Tests run is in flight.
6. Sync the settled release line from `main` into `dev` (back-merge) once the release settles and always before the next promotion. The sync must preserve every `main` release-fix commit and leave `dev`'s rolling release metadata untouched. `git merge -s ours` is allowed only when `main` added nothing outside the eight release-metadata files beyond what `dev` already has; otherwise use a real merge that brings the release fixes into `dev` while resolving the eight release-metadata files to `dev`'s rolling content (`## [Unreleased]` in both changelogs and the top `## Unreleased` section in both What's New files). After verified production publication, advance `dev`'s rolling package version to the next odd minor so Insiders builds sort above the shipped production line.

History that reached `main` before this rule (fast-forward promotions up to `v0.9.4`) stays as it is. Never rewrite `main` to remove it.

Use `release` for the fetch, candidate verification, post-squash release-file finalization and release fixes on `main`, push previews, separately authorized squash/release-fix/back-merge/tag operations and publication observation. Its evidence must bind explicit remote-tracking `dev`/`main` SHAs, the verified non-metadata tree equality, and the tested artifact; bare local branch names are not remote facts.

`test.yml` owns dev checks, packaging and work E2E. Ordinary `main` pushes and PRs targeting `main` do not trigger Actions, including documentation checks. Only a production tag push starts `test-main.yml` and `release.yml`. Main Tests verifies the exact tag at the current `main` head, runs shared `checks.yml` in that tag run and requires all eight source jobs to succeed before either publisher packages. It then runs Work and full Functional E2E on both final packages and records the tested hashes.

The automatic `release.yml` owns publication only: it waits for the exact tag's successful Main Tests run and attempt, validates its evidence, downloads both original packages by that run ID and verifies their recorded SHA-256 before publishing them. It does not call a test workflow, build packages or run tests. Waiting is bounded; failed, cancelled, missing or mismatched evidence blocks release without dispatching replacement tests. The separate manual override in `publish-vscode-marketplace.yml` requires main ancestry and an explicit reason; it is not the automatic continuation and is not an ordinary release shortcut. Neither shape requires the individual `dev` commits in `main` history.

Never:

- merge a feature or bugfix branch directly to `main`;
- fast-forward or `--no-ff` merge `dev` into `main`;
- bump a production release version or freeze production changelog/What's New on `dev` before squashing onto `main`;
- modify or push `main` before the integrated `dev` gate passes;
- push a `main` release squash commit whose non-release-metadata files differ from the verified `dev` candidate;
- start a new promotion while the previous release line has not been synced into `dev`;
- create a production tag from a commit outside `main` history;
- treat a release commit, release-fix commit, main push, tag push, and external publication as one authorization.

Direct commits on `main` are limited to release metadata finalization, release-fix commits under the rules above, and the triage fixes in §8. A release fix must not rewrite, move, or replace an already published release commit, its tag, or the artifacts built from them; before the tag it belongs to that release, and after publication it ships with the next release. Do not push to `main` while a production tag's Main Tests run is in flight: `test-main.yml` and `release.yml` validate the live `main` head against the tag, so a later `main` commit makes that run fail. If a tag's Main Tests fails before publication, fix the failure on `main` as a verified release-fix commit and either replace the unpublished failed tag under §9's explicit authorization and impact assessment or publish the correction as the next patch release.

## 8. Hotfixes

Hotfixes keep the same branch and acceptance contracts: a product fix that needs integration enters `dev` directly or through an independent bugfix PR, and production promotion still satisfies §6–§7. Use `hotfix-release` for the incident-specific checks; it delegates post-squash production patch version files and promotion to `release` rather than pre-bumping production versions on `dev`. A small release fix — a release-metadata correction, a test-authoring defect, or a targeted fix that does not need the integrated `dev` gate — is committed directly on `main` under §7–§8; it is not a hotfix and does not require a `dev` round trip.

Do not build a production side branch from an old release tag when that commit would not belong to `main` history.

If `dev` contains features that cannot ship with the hotfix, the default process is insufficient. Stop and obtain approval for a release-candidate and back-merge strategy that defines:

- how the fix enters both `dev` and `main`;
- how the release line is synced into `dev` before the next promotion;
- how unreleased features are excluded;
- tag, verification, back-merge, and recovery order.

Until that strategy is approved, the hotfix workflow must stop instead of inventing an old-tag cherry-pick path.

### Insiders is published once per `dev` head

An Insiders build belongs to one `dev` head. Once that head's Tests run succeeded and its Insiders build was published, do not re-push, re-run that run, re-tag or otherwise repeat the publication: the rolling artifact gains nothing a user can act on, and a repeated run publishes a duplicate. Continue from the existing run and artifact. A new Insiders build requires a new `dev` commit that changes content.

### Release and post-release failure triage

When a problem is found in a release candidate after the squash, or in a published release, classify it before choosing a branch.

- Release-fix commit on `main` — a release-metadata correction, a test-authoring defect (a wrong expectation, fixture, mock, selector, timing assumption or harness detail with no product change), or a small targeted fix to the release candidate or shipped release that does not need the integrated `dev` gate. Commit it directly on `main` once it is verified locally: focused tests, `check-types`, and release-metadata checks where those files change. Do not route it through `dev` or Insiders, do not push `dev` and wait for `dev` CI to validate it, and do not rewrite the published release commit or move its tag. Keep the release's bilingual changelog and What's New accurate when the fix changes user-visible behavior. Before the tag, include the fix in that release; after publication, it ships with the next release.
- Broader product defect — a real behaviour, lifecycle, persistence, protocol or packaging bug that needs development or the integrated `dev` gate. It keeps the normal path: fix on `dev`, let the `dev` gate and the Insiders build carry it, then promote it to `main` under §7 as a new patch release. A regression test may accompany the fix, but the fix itself is not a direct `main` commit.

A release-fix commit must reach `dev` through the release sync so the next promotion keeps it. The `-s ours` back-merge in §7 is only valid when `main` added nothing outside the eight release-metadata files beyond what `dev` already has; when `main` carries release fixes, use the content-preserving merge so they enter `dev`.

Never relax an assertion until it passes, skip a failing gate, or label a shipping product change as test-only. When the nature of a failure is unclear, verify the product behavior before treating it as a small release fix.

## 9. Tag semantics

- A development release tag must match `dev-vX.Y.Z` and point to exact current `dev` head. `Publish Pre-release` gates publication on full Vitest and each registry publisher's packaged VSIX passing one Linux work smoke and each of four daily workflows on Linux, macOS and Windows. Version preparation and the separately authorized development tag operations belong to `dev-version-bump`.
- A `dev-vX.Y.Z` tag is never a production baseline and must not trigger the Production Release or production Marketplace workflow.
- A production tag must match `vX.Y.Z` and point to the verified final `main` head for that release (the squash commit plus its release fixes); `test-main.yml` rejects a tag that differs from the live `main` head.
- Creating a local tag, pushing it, and replacing a remote tag are separate operations.
- Never move or overwrite an existing tag without explicit approval and an impact assessment. Replacing a failed, unpublished production tag requires that same explicit approval and impact assessment; a published tag is never moved.

## 10. Distribution channels

`npm run vsix` derives the packaged identity from the current branch and the tag pointing at `HEAD`, so a single command produces the correct artifact for each channel. `scripts/package-vsix.mjs` owns this resolution; do not reintroduce a branch-only or tag-only heuristic.

| HEAD | Extension name | Version | Channel | Marketplace track |
| --- | --- | --- | --- | --- |
| `main` + `vX.Y.Z` | `dline` | `X.Y.Z` from the tag; `Y` even | `production` | Release |
| `dev` + `dev-vX.Y.Z` | `dline` | `X.Y.Z` from the tag; `Y` odd | `pre-release` | Pre-release |
| `dev` without a tag | `dline-insiders` | `major.<pre-release minor>.<unix-seconds>` | `insiders` | Release |

The source manifest and Open VSX retain publisher `tuvokyang`; VS Code Marketplace packages use `tuvokyangdline`, applied before compilation through `npm run vsix:vscode-marketplace`. These are separate extension IDs and separate compiled artifacts. Both local `vsix` commands only build and package; VS Code Marketplace uploads must run through GitHub Actions, never locally.

Within each registry, `dline` carries both the release and pre-release tracks; `dline-insiders` is a separate extension with its own version sequence. A pre-release keeps its registry's production manifest identity and differs only by the VSIX pre-release marker (`Microsoft.VisualStudio.Code.PreRelease`, set by vsce `preRelease`) and by the GitHub asset name `dline-X.Y.Z-pre-release.vsix`. Registry gates reject a pre-release VSIX without the marker and a production VSIX that carries it. A Marketplace `version` accepts only three numeric segments, so a semver pre-release suffix such as `0.9.4-rc.1` cannot be published.

Release-content invariants:

- `CHANGELOG.md` (Chinese) and `docs/changelog/CHANGELOG_en.md` (English) are the only current changelog bodies, maintained directly and equivalent in headings and change records. Each holds exactly one bilingual section with the same name: `## [Unreleased]` during development, or one exact `## [X.Y.Z]` once frozen and consistent with `package.json`, never both and never several generations. Each entry states an implemented, verified change in one concise sentence.
- `docs/changelog/history.zh-CN.md` and `docs/changelog/history.en.md` are the only history: one file per language, one non-empty section per archived version, and no per-version directory. Bodies already recorded there keep their content; routine maintenance does not rewrite them. `CHANGELOG.md` is itself the current body, not a generated artifact, and no compatibility index or source footer is generated around it.
- History append is explicit, requires `--version <X.Y.Z>` and reads that exact frozen current. Identical existing bilingual bodies are a no-op; differing content or unrelated missing versions are conflicts, never overwritten. Append writes only `docs/changelog/history.zh-CN.md` and `history.en.md`, leaves current/package/lock/What's New unchanged, never archives `Unreleased` and never publishes. Two sequential file replacements are not a cross-file power-loss transaction: inspect leftover guard/temp state first; a retry can complete only the same frozen version with identical published text and otherwise paired history. Unknown state is refused. Building, Insiders timestamps and temporary manifest changes never invoke archive.
- `Unreleased` records the cumulative actual changes from the latest published production release. Verify that release's tag/commit and its shipped state before writing entries; the preceding commit, PR, archive, local version bump, or development checkpoint is not the baseline. Keep this cumulative record through pre-release and version preparation. Only after verifying an actual production publication may maintenance remove the changes it shipped and advance the baseline, retaining any later dev changes.
- Describe an unreleased feature once by its final behavior. Correct its existing Added/Changed entry as development evolves; do not list fixes to its unshipped intermediate versions as released-product regressions.
- Use Fixed only for a defect present in the release baseline. Omit reverted experiments, intermediate implementations, and changes with no net difference from that release; commit history is evidence, not a changelog outline.
- Rollout-gated (gray-release) features and their changes must not appear in either language of the changelog or What's New. Add them only when the rollout restriction is removed and they ship as regular released features.
- Candidate and historical version sections are non-empty in both languages. Pre-release snapshots follow the applicable pre-release delta range; a production section covers the final net changes since the preceding verified production release, including the pre-release work. Do not copy only the last delta or mechanically concatenate history. Archiving and preparing a version neither prove publication nor assign a release date.
- Production release metadata (`package.json`, `package-lock.json`, frozen bilingual `CHANGELOG` `## [X.Y.Z]`, and bilingual `WHATS_NEW` `## X.Y.Z`) is finalized only on `main` after `git merge --squash <verified-dev-sha>`, strictly relative to the preceding production release on `main`. Do not freeze a production version on `dev`; `dev` keeps `## [Unreleased]` (or odd-minor `dev-vX.Y.Z` pre-releases) so `dev` never conflicts with production release metadata.
- Version preparation replaces one section, not a stack of them. If current already holds an older exact released version not yet archived in history, append and confirm it in both history files first, then replace it with a genuinely curated target-version section. When preparing from cumulative `Unreleased`, verify the preceding release baseline and the final net change, then replace that section with the exact target `## [X.Y.Z]`. Never pass the old version off as the new one, and never leave `Unreleased` beside a frozen version. Then synchronize package, lockfile and both top What's New sections to the target and run `npm run changelog:check`; there is no generated index to refresh. What's New remains independently selected, with the same bilingual version, scope and item count and the parser's supported syntax; do not generate placeholders or concatenate changelog entries.
- A candidate section is the net delta against the preceding released version, never a copy of it. Version `X.Y.Z` lists only behaviour that differs from the previous release's shipped build; a section that repeats the preceding version's entries, keeps its body unchanged, or describes something that release already shipped is a release-blocking defect. Verify every entry against the preceding production tag: `git log <tag>..HEAD`, the owning code at both refs, and the behaviour that actually shipped. An entry with no difference in that range is removed, not reworded. The same rule governs the top What's New section, which additionally stays a curated subset of its own version's changelog.
- Version preparation spans multiple files, not one atomic transaction. A partial update must preserve the complete history, report inconsistency and block packaging; do not fall back to old notes or claim that `finally` recovers a power interruption.
- Insiders is rolling: an untagged integration does not create a permanent version section or bump package/What's New for each commit.

Use `dev-version-bump` for development pre-release preparation on `dev` and for the shared release-file writing and consistency rules that `release` applies on `main` after squashing `dev`.

Version policy:

- A registry keys a version only by publisher, name, and number; the pre-release track is a flag on that number. Production and pre-release therefore split one version space by minor parity, as the VS Code publishing guide recommends.
- Production releases use an even minor (`0.10.0`, `0.10.1`, `0.12.0`). Pre-releases use an odd minor (`0.11.0`, `0.11.1`, `0.13.0`). A pre-release never reuses a number a production release needs.
- Insiders follows the pre-release line: its major and minor are the package version's when the minor is odd, and the next odd minor when the package minor is even, with the patch replaced by a timestamp. Every Insiders build therefore sorts above the production release it follows.
- Production preparation targets the next even minor, or the next patch of the current even minor for a fix release; a new pre-release line targets the next odd minor. The minor never decreases.
- After verified production publication, `dev`'s rolling package version advances to the next odd minor (no `dev` tag required) so Insiders builds sort above the shipped production line; `dev` keeps `## [Unreleased]`.
- Every version bump includes a standalone top `## X.Y.Z` What's New section in both editions. `webview-ui/src/__tests__/vite-whats-new.test.ts` checks it against the package version and bilingual item count; a package-only bump does not satisfy the release contract. Its top section states that version's own delta against the preceding release, never the preceding release's highlights.
- `scripts/release-version-policy.mjs` is the single source of these rules. `scripts/package-vsix.mjs` rejects a `vX.Y.Z` tag with an odd minor and a `dev-vX.Y.Z` tag with an even minor before packaging.
- Versions released before this rule, up to `0.9.4`, keep their numbers; `0.10.0` is the first release under it.

Packaging rules:

- A tagged channel is a release candidate, so the tag version, `package.json`, and the single current section in both languages must already agree before packaging starts. Missing or empty exact-version current content in either language fails; history is not a fallback body. Normal packaging, CI and E2E packaging read that one read-only current body and report the effective `package.json` version; `--version current` reads the same section, while release queries keep requiring the exact `X.Y.Z` without falling back to `current` or history and a formal release tag still demands an accurate version heading. Normal packaging does not scan all history. `npm run changelog:check` is the explicit read-only maintenance check for current/manifest, bilingual versions and history consistency; neither check nor build may hide an archive write. Validate What's New separately as part of the prepared-state gate.
- The untagged insiders channel is a rolling build and skips the versioned changelog gate, because it does not represent a documented release; its draft may still render the current `Unreleased` section.
- An explicit `--channel insiders` (the dev push Tests run) ignores release tags at `HEAD`. A `dev-vX.Y.Z` tag must name the dev head, so the same commit is packaged both as the tagged pre-release and as a timestamped Insiders build; rejecting tagged commits would fail every pre-release's dev Tests run.
- Reject rather than guess: `main` without a tag is the unfinished middle of a promotion, a `vX.Y.Z` tag outside `main` or a `dev-vX.Y.Z` tag outside `dev` means the tag was created on the wrong branch, and any other branch has no channel. A `main` head that adds post-release release fixes (§8) after the production tag has no tag and is not packaged; it is not an unfinished promotion.
- Tag formats must be matched exactly (`^v\d+\.\d+\.\d+$` and `^dev-v\d+\.\d+\.\d+$`). An exact-match tag lookup without format validation makes a development tag package a production identity.
- `package.json` and `README.md` are mutated during packaging and must be restored even when the run aborts.

A deleted Marketplace extension ID cannot be reused, so renaming a channel means creating a new extension entry and losing its installed base. Treat a channel name as a stable public contract.

Packaging is not publishing. Producing a VSIX never implies authorization to publish it; Marketplace publication remains a separate external write under §3.

Registry publication enables both Open VSX and the VS Code Marketplace by default. Each receives its own verified publisher-specific VSIX and SHA-256; do not rewrite a manifest or rebuild after testing. The aggregate gate requires at least one registry to succeed, so report each registry's result separately; skipped/disabled is not published. The GitHub Release retains the default-publisher VSIX asset. The ordered automatic and manual paths are documented in `release`.

The Open VSX job checks the track of an existing version before publishing. A track mismatch fails; a skipped duplicate is not reported as a new publication.

## 11. Workflow and skill authoring rules

Git, PR, and release instructions must:

- use dynamic placeholders such as `<repository>`, `<remote>`, `<head-ref>`, and `<base-ref>`;
- explain how each value is discovered;
- separate read-only inspection, local Git writes, and remote writes;
- use shell-neutral commands or label the required shell explicitly;
- avoid repository-local temporary output files;
- fail when a base cannot be determined instead of falling back to `HEAD`;
- omit maintainer-specific repositories, remotes, and personal branches;
- avoid execution links or examples from another repository.

## 12. Minimum verification scenarios

After changing a Git workflow or skill, verify at least:

1. a clone whose remote is not conventionally named;
2. a fork remote with an arbitrary name;
3. a branch with no upstream;
4. multiple writable remotes;
5. different fetch and push URLs;
6. a feature worktree PR to `dev`;
7. a bugfix worktree PR to `dev`;
8. rejection of an ordinary PR from `dev`;
9. rejection of ordinary development or PR creation from `main`;
10. rejection of promotion when the `dev` gate fails;
11. authorized squash promotion after the complete `dev` gate passes, followed by finalizing production version, bilingual changelog, and bilingual What's New on `main` relative to the preceding production release, verifying non-release-metadata tree equality against the verified `dev` SHA, tagging the final `main` head without waiting for a `dev` sync, and syncing the settled release line into `dev` before the next promotion;
12. `dev-vX.Y.Z` development release tags only from exact `dev` head, with GitHub pre-release and enabled registry publication blocked until full Vitest and each registry publisher's final VSIX passes one Linux work smoke and all four daily workflows on all three platforms;
13. production tag creation only from the final verified `main` commit;
14. a small release fix committed directly on `main` after the release squash (and after publication), verified locally without a `dev` round trip, included in the tag when before it, and carried into `dev` by a content-preserving sync before the next promotion;
15. rejection of a new promotion until the previous release line is synced into `dev`, and rejection of a production tag that differs from the live `main` head.

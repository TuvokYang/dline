---
name: release
description: Use when a verified dev candidate is ready for production promotion to main, or when checking validation and publication of its production tag.
---

# Production Release

Squash a verified `dev` candidate onto `main`, finalize the production version, bilingual changelogs, and bilingual What's New on `main` relative to the preceding production release, commit `release: dev <short-dev-sha>`, apply any small release fixes directly on `main`, create the production tag at the final `main` head, observe the validation/publication chain, and sync the settled release line into `dev` by plain merge (never squash or `-s ours`). A release line on `main` is the squash commit plus any release-fix commits, never the `dev` history. Do not bump the production version or freeze production release notes on `dev` beforehand; finalizing release files on `main` after the squash prevents conflicts with `dev`'s rolling `Unreleased` and odd-minor pre-release line.

Follow `repository-and-release`, and follow the shared release-file formatting and consistency rules in `dev-version-bump` when writing the production files on `main`. Discover repository identity, remote URLs and writable destinations from the current checkout.

## Preconditions

- The integrated `dev` commit is unambiguous and the working tree used for verification is clean.
- `dev` remains on its development state (`## [Unreleased]` and an odd-minor rolling package/lock version, never an even production version); production version bumps are not pre-committed on `dev`. Syncing `main` into `dev` never changes `dev`'s version automatically; an explicit manual bump (`node scripts/version-change.mjs dev-next --version <X.Y.Z>`) is a separate operator step before preparing the next dev and production release.
- The target production version `X.Y.Z` has an even minor, follows the non-decreasing version policy in `repository-and-release`, and has no existing local or remote `vX.Y.Z` tag.
- No unresolved release blocker or unrelated work is being included.
- Small release fixes discovered after the squash or after publication are applied directly on `main` and verified locally; they do not need a `dev` round trip for validation.
- The user has not yet implicitly authorized any commit, push, merge, tag, Release edit, or Marketplace publication.

## 1. Discover repository state

Run the read-only discovery required by the repository contract, then resolve `<repository>` and the remote that exposes both `dev` and `main`.

```text
git branch --show-current
git status --short
git remote -v
git rev-parse --abbrev-ref --symbolic-full-name "@{upstream}"
git branch -vv
```

Fetch only after the user authorizes the network operation. Bind the remote branch tips to explicit remote-tracking refs instead of assuming local `dev` or `main` is current:

```text
git fetch <remote> refs/heads/dev:refs/remotes/<remote>/dev refs/heads/main:refs/remotes/<remote>/main --tags
git rev-parse refs/remotes/<remote>/dev
git rev-parse refs/remotes/<remote>/main
git merge-base refs/remotes/<remote>/dev refs/remotes/<remote>/main
```

Record those exact remote `dev` and `main` SHAs, their merge base, and the changes proposed for promotion. Use the fully qualified refs for every diff, sync-record check, gate binding, and promotion preview; bare local `dev`/`main` refs are not remote facts.

The remote `dev` head must already record the current remote `main` release line through its latest plain-merge sync (`sync: bring main <short-main-sha> into dev`):

```text
git log --oneline -20 refs/remotes/<remote>/dev
```

Find the `sync: bring main <short-main-sha> into dev` merge commit matching the current remote `main` head; `git rev-list --parents -n 1` must show the pre-sync `dev` head as first parent and the named `main` commit as second parent. Confirm `main`'s release fixes outside the eight release-metadata files are present in `dev`; a squash or `-s ours` record that lost `main` fixes is not a valid sync. A missing sync record or missing content means the previous release line has not been synced into `dev`; stop and complete that sync on `dev` first as described in section 7. Squashing on top of it would reapply already-released changes or drop main-only fixes.

## 2. Establish the production baseline and target version

Resolve the preceding production release tag `<previous-release-tag>` (matching `vX.Y.Z`) in verified `main` history (`refs/remotes/<remote>/main`). Never use a `dev-vX.Y.Z` tag as the production baseline.

Confirm:

- the target version `X.Y.Z` has an even minor (`scripts/release-version-policy.mjs`) and does not decrease the minor relative to `<previous-release-tag>`;
- no production `vX.Y.Z` tag already exists locally or remotely;
- `package.json` on the candidate is not marked as preview;
- the net change range to document on `main` is strictly `<previous-release-tag>..<verified-dev-sha>` (equivalently `refs/remotes/<remote>/main..<verified-dev-sha>`), verified with:

```text
git --no-pager log --oneline <previous-release-tag>..<verified-dev-sha>
git --no-pager diff --stat <previous-release-tag>..<verified-dev-sha>
```

Inspect the current `CHANGELOG.md`, `docs/changelog/CHANGELOG_en.md`, `docs/changelog/history.zh-CN.md`, `docs/changelog/history.en.md`, `docs/whats-new/WHATS_NEW.md`, and `docs/whats-new/WHATS_NEW_en.md` on both `refs/remotes/<remote>/main` and `<verified-dev-sha>` so you know whether `<previous-release-tag>` still needs to be archived into history and what exact user-visible delta enters `X.Y.Z`.

## 3. Complete the integrated dev gate

Load `e2e-validation`, then use current scripts and the actual blast radius. These local development/preparation checks are useful, but the source-mode work run followed by a new package is not evidence that the resulting VSIX passed the release gate:

```text
npm run check-types
npm run format -- --since=<comparison-base>
npm run lint
npm run test:smoke
npm run test:run -- <focused-test-file>
npm run test:e2e:work
npm run vsix
```

Load `use-vitest` for the complete Vitest run through its repository-identified background UI process; the focused command above is not a substitute for that full gate. `test:e2e:work` defaults to source mode. A later `npm run vsix` creates a different artifact boundary; never attach the source-run result to that VSIX. Use `use-e2e` for packaged-mode inspection/reproduction and keep exact artifact identity in the required CI/release evidence below. Full functional E2E belongs to the production-tag Main Tests run, one shard per functional folder against the release VSIX; locally use focused files when contracts change, and full functional only on explicit request. Production publication never starts tests. Dev-tier E2E never satisfies a release gate.

Equivalent successful CI evidence from the exact `dev` commit may satisfy a check. The reusable Tests workflow must package one VSIX before E2E, run one work smoke on Linux, then each of four daily workflows on Linux, macOS, and Windows against that exact artifact, and expose it to release jobs. Record the workflow/run, SHA, and artifact identity rather than assuming a feature-branch run covers integrated `dev`.

`npm run vsix` invokes `scripts/package-vsix.mjs`. Use `npm run vsix -- --out <artifact-path>` to select the .vsix output path; the script logs the resolved tag, channel and version. Inspect the artifact's publisher/name/version, pre-release marker and packaged assets against that resolved channel.

## 4. Preview dev-to-main promotion

Show the user:

- `<repository>` and the resolved destination URL;
- verified `dev` SHA, current remote `main` SHA, preceding production tag `<previous-release-tag>`, and target production version `X.Y.Z`;
- the squash method (`git merge --squash <verified-dev-sha>` onto `main`), followed by freezing the current `## [Unreleased]` sections to `## [X.Y.Z]` in bilingual `CHANGELOG` and `## X.Y.Z` in bilingual `WHATS_NEW`, archiving history if `<previous-release-tag>` is not yet archived, and finalizing `package.json`/`package-lock.json` on `main` strictly relative to `<previous-release-tag>`;
- the exact subject `release: dev <short-dev-sha>` using `git rev-parse --short <verified-dev-sha>` and a grouped summary of user-visible changes from the bilingual changelog; omit version numbers and tag names from both the subject and body, as required by `repository-and-release` §1;
- `git diff --stat refs/remotes/<remote>/main <verified-dev-sha>`, the change set entering `main`;
- any known small release fixes to apply directly on `main` before the tag, each verified locally;
- the production tag at the final `main` head after those release fixes, without waiting for a `dev` sync;
- the later release sync into `dev`: a plain merge commit `sync: bring main <short-main-sha> into dev` (`git merge <main-sha>`, never squash or `-s ours`) that brings every `main` fix into `dev` while resolving the eight metadata files by role (`dev` `HEAD` for package/lock and current `Unreleased` changelogs, `main` `MERGE_HEAD` for both histories, and merged bilingual What's New keeping `## Unreleased` above `main`'s released `## X.Y.Z` sections);
- verification evidence;
- recovery approach if the destination changes before the write.

Confirm explicit authorization for the `main` squash/commit, `main` push, each `main` release-fix commit and push, production tag creation and push, and the `dev` merge-sync commit and push as distinct operations.

## 5. Squash onto main, finalize release files, and apply release fixes

Perform only the approved operations in the steps below, stopping before any write not covered by the user's authorization. Preview each push as `repository-and-release` requires. Do not merge a feature or bugfix branch directly to `main`, and never fast-forward or `--no-ff` merge `dev` into `main`.

On a checkout of `main` that matches `refs/remotes/<remote>/main`:

1. If `main`'s pre-squash current changelog holds `## [<previous-version>]` and it is not already recorded in `docs/changelog/history.zh-CN.md` / `docs/changelog/history.en.md`, archive it first with `node scripts/version-change.mjs archive --version <previous-version>` (never archive `Unreleased` or unshipped dev pre-releases). Because `git merge --squash` refuses a dirty tree when `dev` also touches `history.*.md`, either stash/preserve the newly archived `history.*.md` pair around the squash or merge the `<previous-version>` section into the post-squash `history.*.md` without losing either branch's archived releases.
2. Squash the verified `dev` commit onto `main` without committing yet:

```text
git merge --squash <verified-dev-sha>
```

3. Curate the net delta in `CHANGELOG.md`, `docs/changelog/CHANGELOG_en.md`, `docs/whats-new/WHATS_NEW.md`, and `docs/whats-new/WHATS_NEW_en.md` strictly relative to `<previous-release-tag>` (following the formatting, curation, and budget rules in `dev-version-bump` and `repository-and-release`, keeping any archived `<previous-version>` intact in both histories), then freeze and synchronize all six current production release facts with the shared CLI:

```text
node scripts/version-change.mjs release --version X.Y.Z --dry-run
node scripts/version-change.mjs release --version X.Y.Z
```

   Confirm `CHANGELOG.md` / `docs/changelog/CHANGELOG_en.md` carry only `## [X.Y.Z]`, `docs/whats-new/WHATS_NEW.md` / `WHATS_NEW_en.md` carry bare `## X.Y.Z` at the top (at most five entries, <= 128 characters each, matching bilingual order and count), and `package.json` / `package-lock.json` agree on `X.Y.Z` (even minor, non-preview) without changing dependency ranges.
4. Verify product-code tree equality and release-metadata consistency on `main` before committing:

```text
git diff --quiet <verified-dev-sha> -- . ':!package.json' ':!package-lock.json' ':!CHANGELOG.md' ':!docs/changelog/CHANGELOG_en.md' ':!docs/changelog/history.zh-CN.md' ':!docs/changelog/history.en.md' ':!docs/whats-new/WHATS_NEW.md' ':!docs/whats-new/WHATS_NEW_en.md'
npm run changelog:check
npm --prefix webview-ui test -- src/__tests__/vite-whats-new.test.ts
npm run check-types
```

`git diff --quiet` over all non-release-metadata files must succeed: no unverified product code, test, or workflow change may differ from `<verified-dev-sha>`. Any difference outside those eight release-metadata files blocks commit and push.
5. Stage the squashed tree and finalized release files, commit `release: dev <short-dev-sha>`, and push `main` once authorized:

```text
git add -A
git commit -m "release: dev <short-dev-sha>" -m "<reviewed summary of changes>"
git push <remote> HEAD:refs/heads/main
```

6. Apply release fixes directly on `main` when the release needs a small correction: a release-metadata correction, a test-authoring fix, or a targeted fix to the release candidate. Commit each as an ordinary follow-up commit without rewriting the pushed squash commit, and verify it locally with the checks its change requires (`npm run check-types`, `npm run lint`, focused Vitest, and `npm run changelog:check` plus `vite-whats-new.test.ts` when release metadata changes). Ordinary `main` pushes trigger no Actions, so these local checks are the verification; the tag's Main Tests validate the final head. Do not switch to `dev`, push `dev`, or wait for `dev` CI to validate a release fix. Keep the frozen version section in both changelogs and both What's New editions accurate for user-visible fixes. Preview and push those commits under the separate `main` push authorization.

### Production patch releases

A production patch `X.Y.(Z+1)` continues the current even-minor production line on `main`; do not squash the advanced `dev` branch onto `main` for a patch. Prepare the fix on `main` or a maintenance branch based on the previous production tag and merged into `main`; if the fix was developed on `dev`, cherry-pick only the accepted fix commits. Do not change `dev`'s version.

1. Ensure the previous production version is archived in both histories; if not, run `node scripts/version-change.mjs archive --version X.Y.Z`.
2. In the maintenance working tree, prepare both current changelogs as single non-empty `## [Unreleased]` sections holding only the patch notes, and add matching top `## Unreleased` sections with the patch highlights to both What's New editions while keeping the previous `## X.Y.Z` sections below.
3. Run `node scripts/version-change.mjs patch --version X.Y.(Z+1)`; it freezes the prepared notes and What's New into the patch version, updates package/lock, and refuses a target other than the next patch or a missing archived predecessor. Verify with `npm run changelog:check`, `npm run test:run -- webview-ui/src/__tests__/vite-whats-new.test.ts`, and the checks required by the fix.
4. Commit the maintenance fix and patch metadata on `main`, create `vX.Y.(Z+1)` at the final `main` head, and push it. Main Tests and Publish Production validate and publish it with the same gate as a minor release.
5. Sync the settled `main` line into `dev` by plain merge; keep `dev`'s rolling package/lock and current changelogs, and do not advance `dev`'s version. Remove any dev `Unreleased` entries that actually shipped in the patch.

Verify the final `main` head before tagging:

```text
git fetch <remote> refs/heads/main:refs/remotes/<remote>/main
git rev-parse refs/remotes/<remote>/main
git status --short
```

- the final `main` head is the `release: dev <short-dev-sha>` squash commit plus any release-fix commits, and the squash commit's parent is the previous `main` head;
- every non-release-metadata file belonging to the verified candidate still equals `<verified-dev-sha>`, except files changed deliberately by the release-fix commits;
- `package.json`, `package-lock.json`, bilingual `CHANGELOG`, and bilingual `WHATS_NEW` on `main` agree on `X.Y.Z` and pass `changelog:check` and `vite-whats-new.test.ts`;
- the production tag does not yet exist.

If remote `main` moved unexpectedly, stop instead of overwriting it.

## 6. Create and push the production tag

Tag creation and tag push are distinct authorizations, both separate from `main` promotion. A request for local tag creation alone does not authorize pushing it.

Create `vX.Y.Z` only at the final verified `main` head — the `release: dev <short-dev-sha>` squash commit plus any release-fix commits — then show the tag object and target SHA before pushing it to the resolved remote. The tag does not wait for a `dev` sync: `test-main.yml` validates that the tag equals the live `main` head, and `release.yml` rejects a tag that is not the current `main` head. Finish every release fix before creating the tag, and do not push to `main` while the tag's Main Tests run is in flight.

Never move or replace an existing tag without explicit user authorization and an assessment of the publication impact, and never create a production tag from a commit outside `main` history. If Main Tests fails before publication, fix the failure on `main` as a locally verified release-fix commit, then either replace the unpublished failed tag under that explicit authorization and impact assessment, or publish the correction as the next patch release. Never route a release fix through `dev` just to retry a failed tag.

## 7. Sync the release line into dev

The `dev` sync is required before the next promotion (section 1 verifies its recorded `sync: bring main <short-main-sha> into dev` merge). It is a separate, separately authorized local merge and `dev` push; it never blocks the production tag, and a failed or delayed sync is resolved here instead of re-squashing `main`.

Once the release line has settled (the tag is created and its validation and publication have completed, or at latest before the next promotion), resolve the current `main` and `dev` refs and, on a clean `dev` checkout at the current `dev` head, merge `main` by plain merge:

```text
git merge <main-sha>
```

- Never use `git merge --squash` or `git merge -s ours` for this sync: squash loses `main` ancestry and `-s ours` discards `main`'s fixes.
- Bring every `main` release-fix commit into `dev` with its files and tests; confirm each fix is present.
- Resolve the eight release-metadata files by role (do NOT run `git checkout HEAD` across all eight files, which would discard `main`'s archived history and released What's New sections):
  - keep pre-sync `dev` (`git checkout HEAD -- package.json package-lock.json CHANGELOG.md docs/changelog/CHANGELOG_en.md`) so `dev` retains its odd-minor rolling package/lock and `## [Unreleased]` current changelogs;
  - take `main`'s archived histories (`git checkout MERGE_HEAD -- docs/changelog/history.zh-CN.md docs/changelog/history.en.md`, preserving any valid historical entries on both sides);
  - merge `docs/whats-new/WHATS_NEW.md` and `docs/whats-new/WHATS_NEW_en.md` so `dev`'s top `## Unreleased` section stays above `main`'s newly frozen `## X.Y.Z` and earlier sections.
- Complete the merge with the message `sync: bring main <short-main-sha> into dev` (no version or tag).
- After verified production publication, trim shipped entries from `dev`'s `## [Unreleased]` against what shipped. Never change `dev`'s package/lock version during the sync; when the operator is ready to publish a new dev version and the next production version, bump `dev`'s rolling package/lock explicitly with `node scripts/version-change.mjs dev-next --version <X.Y.Z>` before those releases.
- If remote `dev` moved after the verified SHA, redo the merge on the current `dev` head; the sync push is a normal fast-forward, never forced.

```text
git status --short
git log --oneline <dev-sha-before-sync>..HEAD
git diff --stat <dev-sha-before-sync> HEAD
git push <remote> HEAD:refs/heads/dev
```

- the sync merge has `dev` as first parent and the named `main` commit as second parent, and `main`'s fixes are present in `dev`;
- `dev`'s eight metadata files remain in `dev`'s rolling format, including `main`'s released What's New and history sections;
- the sync commit records the current `main` head; a later `main` commit, including another release fix, requires a fresh sync before the next promotion.

A sync covers exactly the `main` head it names. Amending, re-squashing, replacing, or force-pushing the `release: dev <short-dev-sha>` commit changes the `main` head that the sync must cover, so the earlier sync record no longer covers the current `main` head and the next promotion is refused. Repeat the sync against the new `main` head, and never treat an earlier sync as covering a later `main` commit.

## 8. Observe automated release gates

Pushing `vX.Y.Z` starts independent Main Tests (`test-main.yml`) and Publish Production (`release.yml`) runs. Tests belong to Main Tests; publication only consumes their successful evidence and original artifacts:

1. Ordinary `main` pushes and PRs targeting `main` trigger no Actions. Do not wait for a branch run. On the production tag, Main Tests `verify-tag` validates the exact tag, package version and current `main` head. Shared `checks.yml` runs in the tag workflow. `verify-checks` rechecks the head and requires TypeScript, Biome, Smoke and all five Vitest projects to have succeeded in this run.
2. Only then do `package` and `package-marketplace` each build one final production VSIX through `package.yml`. The shared `e2e` gate runs one Linux Work smoke per package, then all four daily workflows on Linux, macOS and Windows, testing both packages in each shard.
3. Main Tests `functional-e2e` runs the six folders against both original packages in one matrix after Work succeeds. `evidence` records both hashes for the successful tag run and attempt.
4. Publish Production `verify-tests` waits for that exact successful tag Main Tests run, validates its evidence, downloads both packages from its run ID and checks their SHA-256. It stages those unchanged bytes for the publisher; it does not build packages, call tests or run E2E.
5. Publish Production `publish` calls `publish-production-release.yml`, publishes the default-publisher VSIX to the stable GitHub Release, and passes both verified original packages and their own hashes to `publish-vsix-registries.yml`. Missing, failed, cancelled or mismatched test evidence blocks publication. No tested VSIX is rebuilt.

Both registries are enabled by default. VS Code Marketplace uploads run only in GitHub Actions; local commands only build and package. Verify the actual GitHub Release asset and each registry result: the aggregate gate requires at least one registry to succeed, and disabled/skipped is not published. Do not replace an asset, rewrite its manifest or substitute a locally rebuilt VSIX after testing.

`publish-vscode-marketplace.yml` is currently `Production Release (Manual Override)`, invoked by dispatch with a tag and reason. It is not an automatic follow-up: it validates main ancestry and builds fresh publisher-specific packages before invoking the shared production publisher. Do not invoke it as a routine retry or use it to claim the normal tested-artifact gate passed. Any exceptional override needs its own explicit authorization and an assessment of the validation/artifact evidence it lacks.

## 9. Final report

Report:

- repository, final `main` squash SHA, any release-fix commit SHAs, and the `dev` merge-sync commit SHA or that the sync is still pending;
- release version and production tag;
- dev integration and production workflow evidence;
- GitHub Release and VSIX asset status;
- each registry's actual published, failed or disabled/skipped status;
- any operation that remains unperformed or requires separate authorization.

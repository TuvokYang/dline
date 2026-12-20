---
name: release
description: Use when a verified dev candidate is ready for production promotion to main, or when checking validation and publication of its production tag.
---

# Production Release

Squash a verified `dev` candidate onto `main`, finalize the production version, bilingual changelogs, and bilingual What's New on `main` relative to the preceding production release, commit `release: dev <short-dev-sha>`, back-merge into `dev`, create the production tag, and observe the validation/publication chain. `main` keeps one commit per release, not the `dev` history. Do not bump the production version or freeze production release notes on `dev` beforehand; finalizing release files on `main` after the squash prevents conflicts with `dev`'s rolling `Unreleased` and odd-minor pre-release line.

Follow `repository-and-release`, and follow the shared release-file formatting and consistency rules in `dev-version-bump` when writing the production files on `main`. Discover repository identity, remote URLs and writable destinations from the current checkout.

## Preconditions

- The integrated `dev` commit is unambiguous and the working tree used for verification is clean.
- `dev` remains on its development state (`## [Unreleased]` or its odd-minor pre-release line); production even-minor version bumps are not pre-committed on `dev`.
- The target production version `X.Y.Z` has an even minor, follows the non-decreasing version policy in `repository-and-release`, and has no existing local or remote `vX.Y.Z` tag.
- No unresolved release blocker or unrelated work is being included.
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

Record those exact remote `dev` and `main` SHAs, their merge base, and the changes proposed for promotion. Use the fully qualified refs for every diff, ancestry check, gate binding, and promotion preview; bare local `dev`/`main` refs are not remote facts.

The remote `main` head must already be an ancestor of the remote `dev` head:

```text
git merge-base --is-ancestor refs/remotes/<remote>/main refs/remotes/<remote>/dev
```

A failure means the previous release's back-merge is missing. Stop and complete that back-merge on `dev` first; squashing on top of it would reapply already-released changes.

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
- the squash method (`git merge --squash <verified-dev-sha>` onto `main`), followed by finalizing `package.json`, `package-lock.json`, bilingual `CHANGELOG` (`## [X.Y.Z]`), history archive (if `<previous-release-tag>` is not yet archived), and bilingual `WHATS_NEW` (`## X.Y.Z`) on `main` strictly relative to `<previous-release-tag>`;
- the exact subject `release: dev <short-dev-sha>` using `git rev-parse --short <verified-dev-sha>` and a grouped summary of user-visible changes from the bilingual changelog; omit version numbers and tag names from both the subject and body, as required by `repository-and-release` §1;
- `git diff --stat refs/remotes/<remote>/main <verified-dev-sha>`, the change set entering `main`;
- the `ours` back-merge that will follow on `dev` (preserving `dev`'s own version and `Unreleased` changelog without conflict);
- verification evidence;
- recovery approach if the destination changes before the write.

Confirm explicit authorization for the `main` squash/commit, `main` push, `dev` back-merge, and `dev` push as distinct operations. Approval for one does not cover the others; a user instruction can explicitly authorize several, and an already granted scope need not be asked again. This workflow grants none. If a hosting platform represents promotion as a PR, ensure the production release metadata is finalized on the squashed `main` candidate rather than pre-bumping production files on `dev`, and complete the `ours` back-merge into `dev` afterward.

## 5. Squash onto main, finalize release files, back-merge, and re-verify

Perform only the approved operations in the steps below, stopping before any write not covered by the user's authorization. Preview each push as `repository-and-release` requires. Do not merge a feature or bugfix branch directly to `main`, and never fast-forward or `--no-ff` merge `dev` into `main`.

On a checkout of `main` that matches `refs/remotes/<remote>/main`:

1. Archive the preceding production release version `<previous-version>` into `docs/changelog/history.zh-CN.md` and `docs/changelog/history.en.md` if `main`'s pre-squash current changelog holds `## [<previous-version>]` and it is not already recorded in history (`npm run changelog:append -- --version <previous-version> --dry-run`, then without `--dry-run`; never archive `Unreleased` or unshipped dev pre-releases).
2. Squash the verified `dev` commit onto `main` without committing yet:

```text
git merge --squash <verified-dev-sha>
```

3. Finalize the six production release facts on `main` (following the formatting, curation, and budget rules in `dev-version-bump` and `repository-and-release`), strictly relative to `<previous-release-tag>`:
   - `CHANGELOG.md` and `docs/changelog/CHANGELOG_en.md`: single frozen `## [X.Y.Z]` section listing only the final net changes in `<previous-release-tag>..<verified-dev-sha>` (verified against code at both refs; no `Unreleased` section beside it, no repeated entries already shipped in `<previous-release-tag>`, and no rollout-gated features). Keep any newly archived `<previous-version>` entry intact in `docs/changelog/history.zh-CN.md` and `docs/changelog/history.en.md`.
   - `docs/whats-new/WHATS_NEW.md` and `docs/whats-new/WHATS_NEW_en.md`: standalone top `## X.Y.Z` section curated from `## [X.Y.Z]` (at most five entries, <= 128 characters each, matching bilingual order and item count, never reusing the preceding release's highlights).
   - `package.json` and `package-lock.json`: synchronize version to `X.Y.Z` (even minor, non-preview) without changing dependency ranges.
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

Then back-merge on `dev` so the `main` squash commit becomes an ancestor of `dev` without overwriting `dev`'s own rolling version or `Unreleased` changelog:

```text
git switch dev
git merge -s ours -m "merge: record main ancestry without changing dev content" <squash-sha>
git diff --quiet <verified-dev-sha> HEAD
git push <remote> HEAD:refs/heads/dev
```

If remote `dev` moved after the verified SHA, merge the squash commit into the current `dev` head instead; the tree check then compares against that head before the merge. The back-merge push is a normal fast-forward; never force it.

The `ours` strategy keeps `dev`'s own tree unchanged, so `CHANGELOG.md`, `docs/changelog/CHANGELOG_en.md`, `docs/whats-new/WHATS_NEW.md`, and `docs/whats-new/WHATS_NEW_en.md` must still hold `dev`'s rolling format (`## [Unreleased]` in both changelogs and the top `## Unreleased` section in both What's New files) after the merge. Never resolve a back-merge by taking `main`'s frozen `## [X.Y.Z]` or `## X.Y.Z` sections into `dev`. If a real merge is used instead of `ours`, leave these four files untouched and verify them against `<verified-dev-sha>`.

An `ours` back-merge covers exactly one `main` head. Amending, re-squashing, replacing, or force-pushing the `release: dev <short-dev-sha>` commit leaves that merge pointing at the obsolete commit, so `main` stops being an ancestor of `dev` and the next promotion is refused. Whenever such a rewrite happens, repeat the back-merge against the new `main` head before any tag or publication operation, and never treat an earlier back-merge as covering a later `main` commit.

Fetch both refs again and verify:

```text
git fetch <remote> refs/heads/main:refs/remotes/<remote>/main refs/heads/dev:refs/remotes/<remote>/dev
git rev-parse refs/remotes/<remote>/main
git merge-base --is-ancestor refs/remotes/<remote>/main refs/remotes/<remote>/dev
```

- the final `main` SHA is the `release: dev <short-dev-sha>` squash commit and its parent is the previous `main` head;
- every non-release-metadata file on `main` equals `<verified-dev-sha>`;
- `package.json`, `package-lock.json`, bilingual `CHANGELOG` (`## [X.Y.Z]`), and bilingual `WHATS_NEW` (`## X.Y.Z`) on `main` agree on `X.Y.Z` and pass `changelog:check` and `vite-whats-new.test.ts`;
- `main` is an ancestor of `dev`, so the `ours` back-merge landed without disturbing `dev`'s version files;
- the production tag does not yet exist.

After actual production publication of `vX.Y.Z` is verified in step 7, follow-up maintenance on `dev` may archive `X.Y.Z` into `docs/changelog/history.*.md` (if needed) and trim already-shipped entries from `dev`'s `## [Unreleased]` while retaining newer `dev` changes.

If remote `main` or `dev` moved unexpectedly, stop instead of overwriting it.

## 6. Create and push the production tag

Tag creation and tag push are distinct authorizations, both separate from `main` promotion. A request for local tag creation alone does not authorize pushing it.

Create `vX.Y.Z` only at the final verified squash commit at the `main` head, then show the tag object and target SHA before pushing it to the resolved remote. Before creating, replacing, or moving the tag, re-run `git merge-base --is-ancestor refs/remotes/<remote>/main refs/remotes/<remote>/dev`; a failure means the back-merge for this exact `main` head is missing, so complete it first. `release.yml` rejects a tag that is not the current `main` head.

Never move or replace an existing tag without explicit user authorization and an assessment of the publication impact, and never create a production tag from a commit outside `main` history.

## 7. Observe automated release gates

Pushing `vX.Y.Z` starts independent Main Tests (`test-main.yml`) and Publish Production (`release.yml`) runs. Tests belong to Main Tests; publication only consumes their successful evidence and original artifacts:

1. Ordinary `main` pushes and PRs targeting `main` trigger no Actions. Do not wait for a branch run. On the production tag, Main Tests `verify-tag` validates the exact tag, package version and current `main` head. Shared `checks.yml` runs in the tag workflow. `verify-checks` rechecks the head and requires TypeScript, Biome, Smoke and all five Vitest projects to have succeeded in this run.
2. Only then do `package` and `package-marketplace` each build one final production VSIX through `package.yml`. The shared `e2e` gate runs one Linux Work smoke per package, then all four daily workflows on Linux, macOS and Windows, testing both packages in each shard.
3. Main Tests `functional-e2e` runs the six folders against both original packages in one matrix after Work succeeds. `evidence` records both hashes for the successful tag run and attempt.
4. Publish Production `verify-tests` waits for that exact successful tag Main Tests run, validates its evidence, downloads both packages from its run ID and checks their SHA-256. It stages those unchanged bytes for the publisher; it does not build packages, call tests or run E2E.
5. Publish Production `publish` calls `publish-production-release.yml`, publishes the default-publisher VSIX to the stable GitHub Release, and passes both verified original packages and their own hashes to `publish-vsix-registries.yml`. Missing, failed, cancelled or mismatched test evidence blocks publication. No tested VSIX is rebuilt.

Both registries are enabled by default. VS Code Marketplace uploads run only in GitHub Actions; local commands only build and package. Verify the actual GitHub Release asset and each registry result: the aggregate gate requires at least one registry to succeed, and disabled/skipped is not published. Do not replace an asset, rewrite its manifest or substitute a locally rebuilt VSIX after testing.

`publish-vscode-marketplace.yml` is currently `Production Release (Manual Override)`, invoked by dispatch with a tag and reason. It is not an automatic follow-up: it validates main ancestry and builds fresh publisher-specific packages before invoking the shared production publisher. Do not invoke it as a routine retry or use it to claim the normal tested-artifact gate passed. Any exceptional override needs its own explicit authorization and an assessment of the validation/artifact evidence it lacks.

## 8. Final report

Report:

- repository, final `main` squash SHA, and the `dev` back-merge SHA;
- release version and production tag;
- dev integration and production workflow evidence;
- GitHub Release and VSIX asset status;
- each registry's actual published, failed or disabled/skipped status;
- any operation that remains unperformed or requires separate authorization.

---
name: hotfix-release
description: Use when a production defect needs an urgent patch and the fix must go through dev integration, release verification, and promotion to main.
---

# Hotfix Release

Ship an urgent patch through the same protected branch and release path as ordinary development.

Follow `repository-and-release`. This workflow owns the production-symptom and releasable-dev decision; use `release` in step 3 to squash verified `dev` onto `main`, finalize the production patch version and bilingual release files on `main` relative to the preceding production release, and complete promotion.

## Default path

```text
prepare the fix on a maintenance branch from the previous production tag/main,
or develop it on dev and cherry-pick only the accepted fix commits onto the maintenance line
  -> targeted verification (and the integrated dev gate when the fix came through dev)
  -> archive the previous production version if it is not yet in history
  -> prepare patch notes and What's New on the maintenance line and run
     node scripts/version-change.mjs patch --version X.Y.(Z+1)
  -> apply any small release fixes directly on main, verified locally
  -> vX.Y.(Z+1) on the final verified main head
  -> sync the settled release line into dev by plain merge without changing dev's version
```

A hotfix does not authorize new features, a feature/bugfix PR to `main`, or a production tag from an old detached tag. A small release fix — a release-metadata correction, a test-authoring defect (a wrong expectation, fixture, mock, selector, timing assumption or harness detail with no product change), or a targeted fix that does not need the integrated `dev` gate — is committed directly on `main` under `repository-and-release` §4 once verified locally; it does not enter `dev` or Insiders and does not use this workflow. Only a product defect that needs `dev` integration follows the path below.

## 1. Establish the production baseline

Dynamically discover `<repository>`, the remote containing the production refs, current `main`, current `dev`, and the latest valid production tag matching `vX.Y.Z`.

Do not select `dev-vX.Y.Z` as the production baseline. It identifies a tested pre-release from `dev`; verify that the chosen production tag belongs to `main` history.

Record the production symptom, affected versions, exact fixes required, non-goals, and recovery requirements. Production patches continue the current even-minor production line on `main` or a maintenance branch based on the previous production tag; they never squash the advanced `dev` branch onto `main`. If the fix needs dev integration, cherry-pick only the accepted fix commits to the maintenance line. Do not change `dev`'s rolling version as part of a patch.

## 2. Implement on dev or an isolated branch

Direct implementation on `dev` is allowed. Use a `bugfix/<slug>` branch or dedicated worktree when isolation is valuable or when a PR is required. Any worktree branch must have a clear owner and must not overlap another active worktree's writes.

Validate the original production symptom and add regression coverage when the behavior is stable and observable.

Commit, push, and PR creation are separate operations. The ordinary hotfix PR base is `dev`, not `main`.

## 3. Finalize the patch release on main

Do not bump the production patch version or freeze production changelog/What's New on `dev`; keep `dev` on `## [Unreleased]` and its odd-minor rolling version. Never bump `dev`'s version automatically as part of the patch or the main-to-dev sync; an explicit manual `dev-next --version` bump is a separate operator step for a future dev and production release.

1. Prepare the maintenance branch from the previous production tag/current `main` head (or use `main` directly for small verified fixes). Bring only the targeted fix commits; if they were developed on `dev`, cherry-pick those commits, not all of `dev`.
2. Verify the patch with focused tests and the checks required by the fix. If the fix came through `dev`, keep the integrated dev gate evidence for those commits.
3. Archive the preceding production version if it is not yet archived: `node scripts/version-change.mjs archive --version X.Y.Z`.
4. On the maintenance line, prepare both current changelogs as single non-empty `## [Unreleased]` sections with the patch notes, and add matching top `## Unreleased` sections with the patch highlights to both What's New editions while keeping the previous `## X.Y.Z` sections below.
5. Run `node scripts/version-change.mjs patch --version X.Y.(Z+1)`; it freezes the prepared notes and What's New, updates package/lock, and rejects any target other than the next patch of the current even production minor. Verify with `npm run changelog:check`, `npm run test:run -- webview-ui/src/__tests__/vite-whats-new.test.ts`, and the checks required by the fix.
6. Commit the fix and patch metadata, merge the maintenance branch into `main` when used, then create/push the production `vX.Y.(Z+1)` tag at the final verified `main` head. Apply any small release fixes directly on `main` and verify them locally as `release` describes.
7. Merge-sync the settled release line into `dev` with a plain merge (never squash or `-s ours`; see `release` §7): keep `main`'s fixes and resolve the eight metadata files by role (`dev` `HEAD` for package/lock and current `Unreleased` changelogs, `main` `MERGE_HEAD` for both histories, and merged bilingual What's New keeping `## Unreleased` above `main`'s released `## X.Y.(Z+1)` sections). Do not change `dev`'s version in this merge; trim only `Unreleased` entries that shipped in the patch.

Follow the automatic validation, functional-test, GitHub Release and enabled-registry stages in `release`. Do not rebuild or manually replace the release VSIX, or invoke the separate manual override as a normal hotfix step.

## 4. When dev contains changes that cannot ship

That is normal after a release: prepare the patch from the production tag/main maintenance line and keep unreleased `dev` changes out. If the fix itself cannot be separated into targeted commits for the maintenance line, or a required migration depends on unreleased `dev` work, stop and obtain explicit approval for a strategy that defines the branch, how the fix enters both `dev` and `main`, how the tag stays in `main` history, and validation/recovery. Never squash the advanced `dev` branch into a patch release or weaken the production workflow's `main` ancestry check.

## 5. Final report

Report the fixed behavior, patch version, source and destination SHAs, dev gate evidence, production workflow status, released VSIX identity, and any release sync or follow-up work.

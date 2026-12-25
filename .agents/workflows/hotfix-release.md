---
name: hotfix-release
description: Use when a production defect needs an urgent patch and the fix must go through dev integration, release verification, and promotion to main.
---

# Hotfix Release

Ship an urgent patch through the same protected branch and release path as ordinary development.

Follow `repository-and-release`. This workflow owns the production-symptom and releasable-dev decision; use `release` in step 3 to squash verified `dev` onto `main`, finalize the production patch version and bilingual release files on `main` relative to the preceding production release, and complete promotion.

## Default path

```text
fix directly on dev, or use an independent bugfix branch
  -> focused verification
  -> if using a PR: independent source branch -> dev
  -> complete integrated dev gate
  -> squash dev onto main, then update patch version/changelog/What's New on main and commit
  -> apply any small release fixes directly on main, verified locally
  -> vX.Y.Z on the final verified main head
  -> sync the settled release line into dev before the next promotion
```

A hotfix does not authorize new features, a feature/bugfix PR to `main`, or a production tag from an old detached tag. A small release fix — a release-metadata correction, a test-authoring defect (a wrong expectation, fixture, mock, selector, timing assumption or harness detail with no product change), or a targeted fix that does not need the integrated `dev` gate — is committed directly on `main` under `repository-and-release` §4 once verified locally; it does not enter `dev` or Insiders and does not use this workflow. Only a product defect that needs `dev` integration follows the path below.

## 1. Establish the production baseline

Dynamically discover `<repository>`, the remote containing the production refs, current `main`, current `dev`, and the latest valid production tag matching `vX.Y.Z`.

Do not select `dev-vX.Y.Z` as the production baseline. It identifies a tested pre-release from `dev`; verify that the chosen production tag belongs to `main` history.

Record the production symptom, affected versions, exact fixes required, non-goals, and recovery requirements. Compare dev with that production baseline before starting the default path: if dev contains changes that cannot ship, or the requested production patch would lower its current minor line, stop at section 5 before preparing version files or proposing promotion.

## 2. Implement on dev or an isolated branch

Direct implementation on `dev` is allowed. Use a `bugfix/<slug>` branch or dedicated worktree when isolation is valuable or when a PR is required. Any worktree branch must have a clear owner and must not overlap another active worktree's writes.

Validate the original production symptom and add regression coverage when the behavior is stable and observable.

Commit, push, and PR creation are separate operations. The ordinary hotfix PR base is `dev`, not `main`.

## 3. Complete the dev gate, promote, and finalize patch release files on main

Do not bump the production patch version or freeze production changelog/What's New on `dev`; keep `dev` on `## [Unreleased]` and its odd-minor rolling version.

Ensure the fix is integrated into `dev` (directly or through an independent PR) and passes the complete integrated `dev` gate on the exact candidate commit.

Only after the `dev` gate passes, load `release` to:

1. squash the verified `dev` commit onto `main`;
2. freeze the current `## [Unreleased]` sections and finalize the patch version (`X.Y.(Z+1)` — the next patch of the current even production minor), bilingual `CHANGELOG` (`## [X.Y.(Z+1)]`), and bilingual `WHATS_NEW` (`## X.Y.(Z+1)`) **on `main`** strictly relative to the preceding production release `vX.Y.Z`;
3. verify non-release-metadata tree equality against `<verified-dev-sha>`, `changelog:check`, `vite-whats-new.test.ts`, and `check-types`, then commit `release: dev <short-dev-sha>` and push `main`; apply any small release fixes directly on `main` and verify them locally as `release` describes;
4. create/push the production `vX.Y.(Z+1)` tag at the final verified `main` head, then merge-sync the settled release line into `dev` with a plain merge (never squash or `-s ours`; see `release` §7): keep `main`'s release fixes and resolve the eight metadata files by role (`dev` `HEAD` for package/lock and current `Unreleased` changelogs, `main` `MERGE_HEAD` for both histories, and merged bilingual What's New keeping `## Unreleased` above `main`'s released `## X.Y.(Z+1)` sections).

Follow the automatic validation, functional-test, GitHub Release and enabled-registry stages in `release`. Do not rebuild or manually replace the release VSIX, or invoke the separate manual override as a normal hotfix step.

## 4. When dev contains changes that cannot ship

Stop. The default hotfix path cannot selectively publish an older product state while keeping the production tag on verified `main` history.

Before continuing, obtain explicit approval for a release-candidate and release-sync strategy that defines:

- the exact branch and base commit;
- how the fix enters both `dev` and `main`;
- how the release line is synced into `dev` before the next promotion;
- how unreleased features are excluded;
- how the final tag remains in `main` history;
- validation, conflict handling, sync, and recovery order.

Do not invent a detached-tag cherry-pick path and do not weaken the production workflow's `main` ancestry check.

## 5. Final report

Report the fixed behavior, patch version, source and destination SHAs, dev gate evidence, production workflow status, released VSIX identity, and any release sync or follow-up work.

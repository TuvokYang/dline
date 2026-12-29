---
name: dev-version-bump
description: Use when preparing a development pre-release or Insiders tag and bilingual notes on dev, or as the release-file writing rules applied on main after squashing dev.
---

# Development Pre-release Preparation and Release-File Rules

Prepare odd-minor development rolling version files and optional pre-release tags on `dev` (or an isolated branch targeting `dev`):

- `dev-vX.Y.Z` pre-release tag at exact `dev` head with matching odd-minor package version;
- `insiders-v<major>.<odd-minor>.<count>` tag at exact `dev` head for the computed Insiders version (section 4).

Neither tag freezes or renames the current changelog or the top What's New `## Unreleased` section. Production release metadata is finalized only on `main` after `git merge --squash <verified-dev-sha>` inside `release`, strictly relative to the preceding production release on `main`, so `dev` never conflicts with production version files. Small release fixes committed directly on `main` under `repository-and-release` §4 are not development preparation; when they change user-visible behavior of the version being released, update that version's frozen bilingual changelog and What's New sections on `main` through `release`.

Follow `repository-and-release` for branch and version policy.

## 1. Confirm branch and channel scope

Inspect the current branch and working tree:

```text
git branch --show-current
git status --short
git branch -vv
```

- For a development pre-release or Insiders tag: work on `dev` or an independent branch such as `chore/pre-release-notes` (mandatory when submitted through a PR to `dev`); stop on `main`.
- For a production release (even minor) or production patch: stop here on `dev` and load `release`/`hotfix-release` instead.

Do not include unrelated or unknown working-tree changes.

## 2. Establish the target and baseline

Confirm the requested channel, target `X.Y.Z`, and exact baseline ref. For cumulative notes use the latest verified production publication and its tag/commit; a `dev-vX.Y.Z` tag or an Insiders tag is not a production baseline. Resolve refs to commits and inspect ancestry, not just spelling. Never choose a baseline by lexicographic tag order or substitute `HEAD` when it is unresolved.

Choose the target using `scripts/release-version-policy.mjs` and `repository-and-release`: development/pre-release versions keep an odd minor, production has an even minor, and the minor never decreases. Stop on wrong parity or a requested older minor; a hotfix that would lower the current dev line or exclude its changes belongs to `hotfix-release`.

```text
git --no-pager log --oneline <previous-baseline-ref>..HEAD
git --no-pager diff --stat <previous-baseline-ref>..HEAD
```

Read the single current section in `CHANGELOG.md` and `docs/changelog/CHANGELOG_en.md`, package/lock versions and both top What's New sections. Stop on missing, empty, conflicting or mismatched section content. Archive and tag creation are not publication evidence and must not assign a release date or advance the production baseline.

## 3. Update development release files

Update all six development facts together; keep `## [Unreleased]` as the single current changelog section and the top What's New section:

- `CHANGELOG.md` (Chinese current body) and `docs/changelog/CHANGELOG_en.md` (English current body): curate entries for the net delta since the latest verified production publication; keep the section `## [Unreleased]`; never add or rewrite `docs/changelog/history.*.md` on `dev`; never rename `Unreleased` to a version;
- `docs/whats-new/WHATS_NEW.md` (Chinese) and `docs/whats-new/WHATS_NEW_en.md` (English default): keep the top `## Unreleased` highlights current (at most five entries, each within 128 characters including the bold lead-in, matching bilingual version/count/order);
- `package.json` and `package-lock.json`: synchronize to the odd-minor development target without changing dependency ranges. Syncing `main` into `dev` never changes these files automatically; the operator bumps them explicitly with `node scripts/version-change.mjs dev-next --version <X.Y.Z>` before publishing the next dev version and production version.

Each changelog entry states one concise sentence describing the actual change. Both languages must describe the same changes in the same order; stop if editions differ in scope or either body is empty. Do not relabel an old body as the new version, repeat entries the preceding release already shipped, or show gated features until they ship as regular features.

Do not bump an even-minor production version, freeze production changelogs, write history, or add a production What's New section on `dev`. Production `## [X.Y.Z]` and `## X.Y.Z` sections are finalized only on `main` through `release` (minor) or `patch` (maintenance patch).

Routine dev integrations update cumulative `Unreleased`; they do not create a permanent Insiders version or change package/What's New on each commit.

## 4. Compute and validate the Insiders version

The Insiders version is `major.<odd minor>.<count>`:

```text
git log --oneline --merges -n 20 dev
git rev-list --parents -n 1 <latest-main-sync-merge>
git rev-list --count <B>..HEAD
```

- `B` is the first parent of the earliest `main → dev` sync merge for the production line paired with the dev package's odd minor (`major.(minor - 1)`) (named by `sync: bring main <short-main-sha> into dev`, or a legacy `merge:` sync commit whose second parent is on `main`); subsequent `main → dev` syncs within the same production minor (such as release fixes or hotfix patches) keep `B` unchanged so the Insiders version stays strictly monotonic, and a newly prepared main line does not change the baseline until `dev-next --version` bumps dev to the next odd minor;
- `count = git rev-list --count B..HEAD` includes those sync merges, `main`'s commits brought in, and every later `dev` commit, with no extra +1;
- require complete history; shallow clones, an unresolvable baseline `B`, or a missing sync merge must stop the operation rather than fall back to a timestamp;
- verified anchor (`0.16` line): `B = f58f63913` (first `0.16` sync `55c933dcd`), merge `43863e401` → count 49 → `0.17.49`, `ca683b4cf` → count 55 → `0.17.55`; each later commit increases the count.

Establish the exact computed version before creating an `insiders-v<version>` tag.

## 5. Validate the prepared state

At minimum run:

```text
npm run check-types
npm run lint
npm run test:smoke
npm run changelog:check
npm --prefix webview-ui test -- src/__tests__/vite-whats-new.test.ts
```

`changelog:check` validates current/manifest, bilingual versions and complete history and never writes. The What's New test fails when either edition is malformed, when the first section's version differs from `package.json`, or when the two editions differ in version or item count; an `## Unreleased` first section is valid on dev/Insiders builds.

Run focused Vitest, functional E2E, Storybook or package checks required by the changed surface. When preparing a pre-release candidate, load `e2e-validation`; do not substitute full functional or dev-tier E2E for the required work gate. Review the final diff and ensure only intended release-preparation files and approved companion changes are present.

## 6. Commit and PR boundaries

A commit is optional and requires its own authorization. If approved, stage only owned files. Follow `repository-and-release` §1: describe the staged changes without version numbers in the subject or body.

```text
chore(release): align package metadata and bilingual pre-release notes

Docs:
- Explain how terminal reuse keeps tasks separate.
- Highlight faster access to long conversations in both languages.
```

Push and PR creation require separate authorization. If an ordinary PR is created, its head must be an independent branch and its base must be `dev`. Direct `dev` work is not submitted as a PR source.

Do not create `vX.Y.Z` here. Preparation, commit, push and PR operations do not authorize a development tag; use section 7 only for a requested tag.

## 7. Development and Insiders tags

1. Resolve the writable repository/remote through `repository-and-release` and verify the prepared commit is both local and the resolved remote `dev` head. Stop if dev moved, the version is invalid for its channel, the release files disagree, or the exact tag already exists locally or remotely.
2. Show repository and push URL, exact dev SHA, tag name and destination ref. Obtain local tag-creation authorization separately from tag-push authorization; a user instruction may grant both explicitly.
3. Only after local tag creation is authorized, create the tag at the verified dev commit:
   - pre-release: `git tag -a dev-vX.Y.Z <verified-dev-sha> -m "Dline X.Y.Z pre-release"`;
   - Insiders: `git tag -a insiders-v<version> <verified-dev-sha> -m "Dline <version> Insiders"`, where `<version>` equals the computed count version for that SHA.
   Inspect its target read-only and require equality with the verified dev SHA.
4. Refresh the dev-head fact under the applicable network authorization and stop if it moved. Show the tag object, target SHA and exact destination in the push preview. Only after tag push is authorized, push that exact tag ref. Never move or overwrite an existing tag.
5. Observe the tag-triggered workflow:
   - `dev-vX.Y.Z` triggers `Publish Pre-release` (`release-draft.yml`), which reads the current `Unreleased` changelog body and reports the tag/manifest version; publication waits for full Vitest and both publisher-specific final VSIX files to pass one Linux work smoke and all four daily workflows on Linux, macOS and Windows;
   - `insiders-v<version>` triggers Insiders publication (`publish-insiders.yml`), which validates the tag equals the computed version and points at current `dev` head; ordinary `dev` pushes do not publish Insiders. Record the commit, run, and each artifact's name and SHA-256.
6. Verify the public GitHub release and `publish-vsix-registries.yml` results. Both registries are enabled by default and each receives its own tested artifact; Marketplace uploads run only in GitHub Actions. Report each result separately; disabled/skipped is not published. Do not rebuild or replace a tested asset to repair a publication failure, and never re-tag or repeat a published Insiders build: a new build needs a new content-changing `dev` commit and tag.

## 8. Report

Report channel, target version, exact baseline and candidate SHAs, changed release files, verification and outstanding commit/push/PR work. For a requested tag, also report tag target, tag-push status, workflow run, tested VSIX identity and actual publication results. Do not imply production promotion occurred.

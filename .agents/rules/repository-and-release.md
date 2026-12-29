# Repository, Branch, and Release Contract

Owns repository identity, branch roles, authorization, compatibility and release acceptance;
procedures: `dev-version-bump`, `release`, `hotfix-release`, `create-pull-request`. Never
hard-code owners/remotes/URLs/personal branches.

## 1. Branches and commits

- `dev`: integration branch; authorized commits may go directly there; the full gate applies
  before promotion.
- `main`: no development. Direct commits only finalize metadata, apply release fixes
  (correction, test-authoring or small verified fix), or §6 triage. No
  features/refactors/work needing the `dev` gate.
- Independent branches (`feature/*`, `bugfix/*`, `docs/*`, `refactor/*`, `chore/*`) are
  recommended for PRs; a remote name is never a branch role.
- Keep version numbers and versioned tag names out of every commit subject and body; tags,
  manifests and release notes carry the version.

## 2. Discovery, authorization and local verification

Before Git/PR writes, establish branch, tree state, remotes, upstream and tracking
(`create-pull-request`/`release`); resolve repository/destination by explicit instruction,
upstream, platform PR/MR metadata or a current user's writable fork. Ask on ambiguous
upstream/remotes/target/base/org/fork or config change. Never trust a remote by name, push to
first remote, hard-code owner/URL/alias, mix GitHub/GitLab, or change remotes silently.

Before each remote write show repository/push URL, source ref/SHA, destination ref, push kind,
expected remote SHA for force-with-lease, outgoing commits. Commit, push,
force-with-lease, PR/MR create/review/reply/merge, `dev` push, `main` commit/squash/push,
`main`→`dev` sync, tags and publication need separate authorizations. Local tag creation
grants neither push nor publication. Never unconditional `--force`; approved replacement
binds `--force-with-lease` to refreshed SHA.

Local verification precedes every push: reproduce failures before editing; verify affected
tests and re-run only what new edits invalidate; never push failing tests, unverified work to
read CI, speculative follow-ups or weaken/skip/disable a test. Hosted-runner-only changes need
a preview of the impossible local check and what the run proves.

## 3. Worktrees, PRs and dev gate

Parallel worktrees use own branches, never shared `dev`/`main`; no concurrent same-branch or
overlapping-path writes. A worktree commit authorizes no push/PR/merge/cleanup; removal or
history rewrite needs separate authorization.

Ordinary PR (`create-pull-request`): source is an independent branch (`dev` work moves to one
first); `main` is never a development branch; feature/bugfix branches target `dev`; fork PRs
keep repos distinct and never push to the base repo. `dev -> main` is a release promotion.

After changes enter `dev`, run checks by blast radius: TypeScript/generated-code, format/lint,
Smoke/Vitest, applicable E2E; one final VSIX per publisher (Linux work smoke + four daily
workflows on three platforms); full functional E2E only for production validation or
investigation; no dev-tier E2E in required gates; VSIX identity/content checks; release-file
consistency for a tagged `dev-vX.Y.Z` pre-release. Promote only when this gate passes and
candidate SHAs are unambiguous; one branch's tests are not the integrated gate.

## 4. Promotion and release sync

`release` owns steps/authorizations. Squash verified `dev` onto `main` as
`release: dev <short-dev-sha>` (no `dev` history); the line is squash + optional release fixes
+ production tag. Production patches `X.Y.(Z+1)` continue the current even-minor line on
`main` (or a maintenance branch based on the production tag and merged into `main`) without
squashing the advanced `dev`; prepare them with `scripts/version-change.mjs patch` and keep
`dev`'s version unchanged.

On `main`: (1) `git merge --squash <verified-dev-sha>`; (2) finalize the eight metadata files
(package/lock, changelogs, history, What's New) as even-minor `X.Y.Z` net delta from the
preceding production tag; (3) verify non-metadata tree equals `<verified-dev-sha>` plus
`changelog:check`, `vite-whats-new.test.ts`, `check-types`; (4) apply small release fixes;
(5) tag the final `main` head, not waiting for dev sync or `main` pushes in tests.

Sync the settled `main` line into `dev` by plain merge (never squash or `-s ours`, which lose
`main` commits/fixes): on clean `dev`, `git merge <main-sha>`, commit
`sync: bring main <short-main-sha> into dev`. Keep every `main` release fix; resolve the eight
metadata files by role — keep `HEAD` (`dev`) for `package.json`, `package-lock.json`,
`CHANGELOG.md` and `docs/changelog/CHANGELOG_en.md`, take `MERGE_HEAD` (`main`) for
`docs/changelog/history.zh-CN.md` and `docs/changelog/history.en.md`, and merge
`docs/whats-new/WHATS_NEW.md` / `WHATS_NEW_en.md` so `dev`'s top `## Unreleased` stays above
`main`'s released `## X.Y.Z` sections. After verified publication, trim shipped entries.
Syncing `main` into `dev` never changes `dev`'s package/lock version automatically; an
explicit manual `dev-next --version` bump is a separate operator step before publishing the
next dev version and production version.

Never: merge to `main` directly; ff/`--no-ff` merge `dev` to `main`; squash or `-s ours` sync
`main` to `dev`; freeze production metadata on `dev`; promote before the previous line is
synced; tag outside `main` history; combine release/fix/push/tag/publication authorizations.
Direct `main` commits only finalize metadata, apply release fixes or do §6 triage. Failed
pre-publication Main Tests: fix on `main`, then replace the unpublished tag (§5) or ship the
next patch; evidence binds remote SHAs, metadata equality and artifact.

## 5. Tags

- `dev-vX.Y.Z` only at exact `dev` head; `Publish Pre-release` gates on full Vitest and the
  publisher VSIX gate (§3); prepared in `dev-version-bump`; never a production baseline. It
  never renames the current changelog; packaging reads current `Unreleased` and the
  tag/manifest version.
- `insiders-v<major>.<odd-minor>.<count>` only at exact `dev` head for the computed version
  (§7); pushing it publishes Insiders; ordinary `dev` pushes do not.
- `vX.Y.Z` only at verified final `main` head (squash + release fixes); `test-main.yml` rejects
  a tag differing from live `main`.
- Tag creation, push and replacement need separate authorizations; never move published tags.

## 6. Hotfixes, Insiders and failure triage

Hotfixes keep the same branch/acceptance contracts; production patches continue the current
even-minor line on `main`/a maintenance branch and never squash the advanced `dev`.
`hotfix-release` owns incident checks; never pre-bump `dev` or change `dev`'s version during
a patch or sync. If dev contains unreleased work, only the targeted fix commits enter the
maintenance line; otherwise stop for an approved strategy.

An Insiders build belongs to one `dev` head and its `insiders-v<version>` tag, equal to the
computed count version at current `dev` head. After publication never re-push, re-run, re-tag
or repeat; a new build needs a new content-changing `dev` commit and tag.

Triage: a `main` release fix is a metadata correction, test-authoring defect
(expectation/fixture/mock/selector/timing/harness, no product change), or small targeted fix;
otherwise fix in `dev` and promote a new patch. Release fixes reach `dev` via the merge sync;
never weaken assertions or label a shipping change test-only.

## 7. Distribution, versions and release files

`npm run vsix` resolves channel from branch and tag at `HEAD` (`scripts/package-vsix.mjs`):
`main`+`vX.Y.Z` → `dline` X.Y.Z (production); `dev`+`dev-vX.Y.Z` → `dline` X.Y.Z
(pre-release); untagged `dev` → `dline-insiders` major.odd-minor.count, count =
`git rev-list --count B..HEAD`, where B is the first parent of the earliest `main`→`dev` sync
merge for the production line paired with the dev package's odd minor (`major.(minor - 1)`)
(so repeated syncs for release fixes or hotfixes within the same production minor never reset
the count, and a newly prepared main line cannot reset it before an explicit dev version bump);
count includes those sync merges, `main`'s commits and later `dev` commits.
Publishers: Open VSX `tuvokyang`, Marketplace `tuvokyangdline`; local `vsix` builds only,
uploads only in Actions. Pre-releases keep production identity plus vsce marker
`Microsoft.VisualStudio.Code.PreRelease` and asset `dline-X.Y.Z-pre-release.vsix`; gates reject
mismatched markers.

Release files (writing/format rules in `dev-version-bump`/`writing-documentation`):
- Current `CHANGELOG.md`/`CHANGELOG_en.md` hold one section: `## [Unreleased]` on `dev`
  (pre-release/Insiders tags never rename it) and frozen `## [X.Y.Z]` on `main` after the
  release commit; `history.*.md` hold archived versions, never rewritten; `Unreleased` is
  never archived. A production patch finalizes prepared patch notes on `main` to
  `## [X.Y.(Z+1)]` through `node scripts/version-change.mjs patch --version X.Y.(Z+1)` after
  archiving the preceding version; committed `main` never carries `Unreleased`.
- `Unreleased` is cumulative since the latest verified production publication; after verified
  publication, trim shipped entries from `dev`, keeping later dev changes. Never show gated
  features as shipped.
- Candidate/history sections are non-empty in both languages and cover the net delta against
  the preceding verified release. What's New: ≤5 entries within 128 characters including a
  bold lead-in, matching bilingual version/count/order, never the prior release's highlights;
  `dev` top stays `Unreleased`, production freezes it to `## X.Y.Z`.
- Production metadata is finalized only on `main` after `merge --squash` (minor releases) or
  patch maintenance; `dev` keeps `Unreleased` and an odd-minor rolling package/lock, never an
  even production version. Policy (`scripts/release-version-policy.mjs`): production even
  minors; pre-release odd never reuse production numbers; Insiders is odd major/minor (next odd
  when even) with the count patch; minor never decreases; `dev`'s rolling version is bumped
  only manually with `node scripts/version-change.mjs dev-next --version <X.Y.Z>`, never by a
  `main`→`dev` sync.
- Version metadata and changelog writes use the shared CLI (`scripts/version-change.mjs`
  `check`/`status`/`release`/`patch`/`dev-next --version`/`archive`); never migrate history
  manually.
  `package.json` and the single current section in both languages; `changelog:check` reads only;
  validate What's New separately. Untagged insiders skips the versioned gate; `--channel
  insiders` ignores tags at `HEAD`. Untagged `main`, wrong-branch or malformed tags
  (`^v\d+\.\d+\.\d+$`, `^dev-v\d+\.\d+\.\d+$`, `^insiders-v\d+\.\d+\.\d+$`) and post-tag `main`
  fixes are not packaged; packaging restores `package.json`/`README.md` on abort.
- Registry publication enables Open VSX/Marketplace with verified VSIX/SHA-256; never rebuild
  after testing; report each registry; GitHub Release keeps the default VSIX.

## 8. Workflow/skill authoring and verification

Git/PR/release instructions use placeholders (`<repository>`, `<remote>`, `<head-ref>`,
`<base-ref>`), explain discovery, separate reads from writes, use neutral commands or label
the shell, avoid repo-local temp files and external links; verify remote
topologies, rejection paths, promotion/sync metadata and tag rules.

---
name: writing-config-agentignore
description: Guides users to author `.agentignore` rules that remove individual agent permissions with `-r`, `-w`, `-x`, and `-s`, including precedence, nested files, `!include`, and the boundary with `.gitignore`. Use when restricting what Dline may read, write, execute, or list, or when explaining `blocked by .agentignore`. Do not use for checkpoint visibility or for documenting `.gitignore` itself.
---

# Advise on Agent Permission Rules

`.agentignore` states what the agent may do with workspace paths. It uses `.gitignore` syntax plus trailing permission attributes, so one rule can hide a directory from listings without blocking an exact read, or make a directory read-only.

## The User Owns This File

`.agentignore` is user-authored configuration. Dline must not create, write, patch, or delete it, even when the file is absent.

- When a restriction is needed, propose the exact rule text and explain where it belongs. Ask the user to create or edit `.agentignore` in the VS Code editor and save it.
- Do not call `write_to_file`, `apply_patch`, or any other write tool for this file. A tool-based edit is refused after the file exists, and the user must remain the author of a permission boundary.
- After the file exists, Dline cannot read it either, because the rule file protects itself. If the current rules matter for the task, ask the user to paste the relevant content into the conversation.
- Explain the format before asking for the edit: `.gitignore` syntax, one rule per line, attributes at the end, and a line without attributes removes every permission.

## Files and Precedence

| Filename | Status |
| --- | --- |
| `.agentignore` | Preferred |
| `.dlineignore` | Accepted when `.agentignore` is absent |
| `.clineignore` | Accepted when the first two are absent |

Only the highest-precedence file in a directory contributes rules. Do not keep two names in the same directory and expect both to apply.

A nested `.agentignore` applies below its directory. The root file still applies, so a nested file can add restrictions but cannot silently re-allow something the root forbids.

Each rule file also protects itself: the loader appends its own filename with no attributes, so the rule removes every permission from the rule file itself (`src/core/ignore/IgnoreController.ts:553-562`). This has a practical consequence:

- The user creates the first version. Do not use a file tool even when `.agentignore` is absent; provide the suggested text instead.
- After that, Dline cannot read or edit the file with its file tools. `write_to_file` and `apply_patch` call `checkWritePath`, and `read_file` calls `checkClineIgnorePath`; all of them refuse the rule file (`src/core/task/tools/ToolValidator.ts:35-57`, `WriteToFileToolHandler.ts:430-432`, `ApplyPatchHandler.ts:459-466`).
- Only the user revises it, in the VS Code editor. Dline can suggest replacement text or keep mutable rules in an `!include` target; only the rule file's own filename is appended, so an included file is not automatically protected.

## Permission Attributes

Attributes go at the end of the line. A line without attributes removes every permission, which is what a plain ignore file has always meant.

| Attribute | Permission removed | Observable effect |
| --- | --- | --- |
| `-r` | read | `read_file`, `search_files`, and other readers refuse the path; the error says `blocked by .agentignore` |
| `-w` | write | Edits and writes refuse the path; the path remains readable |
| `-x` | execute | The directory cannot be used as a command working directory |
| `-s` | scan | The path is hidden from listings and searches, but an exact path is still readable |
| none | all four | The path is fully off limits |

Attributes can be combined: `-s -w`, `-sw`, and `-ws` are equivalent. A trailing token must match `-[rwxs]+`; anything else stays part of the pattern.

```gitignore
# No attributes: no read, no write, no execute, no scan
secrets/

# Hidden from listings and search, still readable by exact path
generated/ -s

# Read-only vendor tree
vendor/ -w

# Hidden and read-only
build/ -sw

# A literal filename ending in -w: escape the space before it
build\ -w
```

## Suggesting an Edit

Tell the user which file to edit and give a ready-to-paste block. For example:

```gitignore
# Block reading and writing
secrets/

# Keep vendored code readable but immutable
vendor/ -w

# Hide generated output from listings; exact reads still work
generated/ -s
```

Then state: save this as `<workspace>/.agentignore` in the VS Code editor. Do not offer to apply it with a tool.

## What Each Permission Does and Does Not Do

- `-r` is the hard boundary. Naming the path directly does not lift it, and `search_files` refuses rather than descending. `executeCommand` also checks simple file-reading commands such as `cat`, `grep`, `Get-Content`, and `Select-String` against the read permission.
- `-s` is only a discovery decision. A caller that already knows the exact path can still read it, provided `-r` was not also removed.
- `-w` is enforced at write admission for file-writing tools; the path remains readable.
- `-x` is checked when a command's working directory is the restricted directory. It does not stop a command elsewhere from naming that directory as an argument.

## `.gitignore` Is a Different Authority

`.gitignore` prunes scans and drives checkpoint visibility. It never grants or removes agent read/write/execute permission.

- A file excluded only by `.gitignore` is still readable by the agent unless `.agentignore` also excludes it.
- A negation in `.agentignore` can re-admit a path excluded by `.gitignore`, for example `!audit.log -s` keeps `audit.log` readable while hiding it.
- Checkpoints use `.gitignore` plus the built-in floor, never `.agentignore` (`IgnoreController.toRepositoryGitignoreContent`). Restricting agent access does not hide files from checkpoints.

The built-in scan floor is `.git`, `node_modules`, `dist`, `build`, `out`, and `tmp`. It only affects scanning. `.git/` is additionally always read-only, so the agent can read repository metadata but cannot rewrite it.

## Includes

`!include <path>` inlines another rule file. The path is resolved against the workspace root, not against the including file. A missing target is skipped with a debug log. Includes are not expanded recursively, so an included file that itself contains `!include` keeps that line as an ordinary rule.

```gitignore
!include .agents/agentignore/secrets.rules
!include .agents/agentignore/generated.rules
```

Use includes for shared rule fragments; keep path-specific rules in the nearest nested `.agentignore`.

## Verify

- `list_files` marks a lock symbol on entries the listing may not show; a fully restricted path is absent, and a `-s` path is absent from listings but still readable by exact path.
- A refused read reports `blocked by .agentignore`, not a generic not-found error.
- Search refuses a directly named restricted path instead of returning empty results, so an empty result is not confused with a permission denial.
- Changes are watched at the workspace root; after the user saves the file, the new rules reload without restarting the task.
- Do not try to read `.agentignore` to confirm its content. Ask the user to paste it, or verify only through the observable tool behavior above.

## Common Mistakes

| Symptom | Cause | Fix |
| --- | --- | --- |
| Agent still reads a secret after `-s` | `-s` only hides from listings | Use `-r` or no attributes |
| Agent reads a `.gitignore`-excluded file | `.gitignore` is not an agent permission | Add the path to `.agentignore` |
| Checkpoints stop tracking a path | `.agentignore` was expected to control checkpoints | Checkpoints follow `.gitignore`; use that file instead |
| Attribute treated as part of the filename | Attributes were not last, or a space was escaped | Put attributes at line end; escape a literal trailing token |
| Only one of two rule files applies | Both names exist; only the first wins | Keep one file per directory |
| Nested rule ignored at the root | Nested rules only apply below their directory | Move the shared rule to the root file |
| Include does nothing | Path is relative to the including file | Resolve it from the workspace root |
| Agent creates or edits `.agentignore` | The file looks like ordinary project config | Provide suggested text and ask the user to save it in the editor |
| Agent cannot read the current rules | The rule file protects itself | Ask the user to paste the relevant rules into the conversation |

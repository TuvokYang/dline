---
name: writing-config-bashrc
description: Configures the workspace shell environment through `.agents/bashrc.yml`, covering version 1 validation, platform and terminal-profile layering, environment removal, startup scripts, and pre/post commands. Use when a project needs a reproducible shell environment for Dline commands. Do not use for editing a user's personal `~/.bashrc`, `~/.zshrc`, or PowerShell profile.
---

# Write a Workspace Shell Configuration

`.agents/bashrc.yml` gives one workspace a reproducible shell environment for commands Dline runs in its terminals. It is project configuration, not a replacement for the user's login shell files.

## Scope

- Path: `<workspace>/.agents/bashrc.yml`.
- The file applies only when the command's working directory is inside the workspace that owns it (`ShellEnvironmentConfigLoader.resolve`). A command in an external directory loads nothing.
- A missing file is normal and means no overrides.
- The configuration is read at command launch. An edit takes effect on the next command; the loader caches by path, mtime, size, profile, and platform.
- This file does not set `shellIntegrationTimeout` or `terminalReuseEnabled`; those are Dline settings.

## Schema

The root accepts exactly `version`, `environment`, and `platforms`. Every unknown key is an error.

```yaml
version: 1
environment:
  PROJECT_MODE: local
  OPTIONAL_TOOL: null
platforms:
  win32:
    environment:
      PATH: "${workspaceFolder}\\tools;${env:PATH}"
    profiles:
      powershell-legacy:
        environment:
          PROJECT_SHELL: powershell
        startupScripts:
          - scripts/setup.ps1
        preCommands:
          - $env:DLINE_TASK = "1"
        postCommand: Remove-Item Env:DLINE_TASK -ErrorAction SilentlyContinue
  linux:
    environment:
      PATH: "${workspaceFolder}/tools:${env:PATH}"
    profiles:
      bash:
        startupScripts:
          - scripts/setup.sh
  darwin:
    profiles:
      zsh:
        startupScripts:
          - scripts/setup.sh
```

### Layers

Values merge in this order, with later layers winning:

1. root `environment`
2. `platforms.<platform>.environment`
3. `platforms.<platform>.profiles.<profile>.environment`

`<platform>` is one of `win32`, `linux`, `darwin`. A profile is a terminal profile id resolved by `resolveTerminalProfileId` (`src/utils/shell.ts`); Windows PowerShell ids include `default`, `powershell`, `powershell-7`, and `powershell-legacy`, plus `cmd` and `bash`/`wsl-bash`. POSIX profiles are the shell profile ids such as `bash` and `zsh`.

A profile key that no terminal profile can resolve is rejected by the settings UI; a YAML file written by hand may contain it but it never applies.

### Environment Values

- `string`, `number`, and `boolean` values are converted to strings.
- `null` removes the variable from the launched environment. Use it to drop an inherited variable instead of setting it to an empty string.
- `${workspaceFolder}` expands to the resolved workspace root.
- `${env:NAME}` expands from the process environment. A missing variable becomes the empty string here, unlike MCP descriptors, which leave the reference literal.

### Conda Environments

Activation mutates the shell session, so it belongs in `preCommands`, never in `environment`:

```yaml
version: 1
platforms:
  win32:
    profiles:
      powershell:
        preCommands:
          - conda activate dline
  linux:
    profiles:
      bash:
        preCommands:
          - conda activate dline
  darwin:
    profiles:
      zsh:
        preCommands:
          - conda activate dline
```

- Keep the entry as one bare `conda activate <name>` line. The chat Environment Manager detects it with `/^conda\s+activate\s+(.+)$/i` over `preCommands` (`webview-ui/src/components/chat/ShellEnvironmentModal.tsx:95-101`); wrapping it in `conda run`, `bash -c`, or an explicit `source` makes the manager show "None".
- The names that manager offers come from `conda info --envs --json` (`listCondaEnvironments`). `envs_details[path].name` wins, the root prefix is reported as `base`, other entries fall back to their directory name, and the result is deduplicated and ordered active, base, then alphabetical (`src/core/controller/file/listCondaEnvironments.ts:20-79`). Write the name, not the directory, when the two differ.
- Activation only works when that shell has already evaluated conda's init hook; Dline does not add it. When the terminal profile does not load it, check the hook into a sourced startup script, for example `conda shell.bash hook` evaluated from `scripts/conda.sh`. A failed activation is reported as `preCommands[...] failed` and the command still runs in the inherited environment.
- The Environment Manager saves only the current platform and profile section: it rewrites `platforms.<platform>.profiles.<profile>` and leaves sibling profiles intact. It refuses to save when `bashrc.yml` changed on disk since it was read, so reload the file after a hand edit.

## Startup Scripts and Commands

`startupScripts` establish the environment before commands run. In the VS Code terminal they run during terminal initialization (`createVscodeLaunchConfiguration`); in the standalone terminal they are applied before each command. Either way they are not re-sourced for every VS Code command. A relative path resolves against the workspace root; an absolute path is normalized. The script must end with an extension the active shell can source:

| Shell kind | Executed extensions | Behavior |
| --- | --- | --- |
| PowerShell | `.ps1` | Dot-sourced into the current session, so variables/functions persist |
| PowerShell | `.bat`, `.cmd` | Called through `cmd`, then the child `set` output is copied into the PowerShell environment |
| cmd | `.bat`, `.cmd` | `call`ed in the current `cmd` session |
| POSIX | `.bashrc`, `.bash`, `.sh` | Sourced with `.` |

Any other extension is not executed; Dline records `startupScripts[index] failed` in the command's diagnostics instead of failing the command.

`preCommands` run after startup scripts and before the user command. `postCommand` runs after the user command. Both are expressions in the active shell, not executable paths. A failure is written to diagnostics as `preCommands[index] failed` or `postCommand failed`; it does not replace the user command's exit status.

Keep startup scripts idempotent. They run for every command in a reused terminal, so appending to `PATH` without a guard grows it on each execution.

## Validation and Failure Behavior

`parseShellEnvironmentConfiguration` (`src/integrations/terminal/shell-environment.ts:125-144`) enforces:

- root is a mapping;
- `version` is exactly `1`;
- `platforms` is a mapping whose keys are only `win32`, `linux`, `darwin`;
- `environment` is a mapping of scalar or `null` values;
- `startupScripts`, `preCommands`, and `postCommand` are non-empty strings.

An invalid file raises `Invalid .agents/bashrc.yml at <path>: <reason>`. `CommandExecutor` logs the failure and continues without the project configuration (`src/integrations/terminal/CommandExecutor.ts:233-280`); the command still runs, so a broken file manifests as missing environment rather than a blocked command.

## Verify

1. Run a command in the workspace and inspect its environment:
   - PowerShell: `Get-ChildItem Env:PROJECT_MODE`
   - POSIX: `printenv PROJECT_MODE`
2. Check the command diagnostics in the Dline output for `startupScripts[...] failed` or `preCommands[...] failed`.
3. Test from a subdirectory and from an external directory; only the former should apply the file.

## Common Mistakes

| Symptom | Cause | Fix |
| --- | --- | --- |
| Variables absent | File outside the workspace root, or command cwd outside it | Keep the file at `<workspace>/.agents/bashrc.yml` |
| Environment grows on each command | Startup script appends without a guard | Test before appending, or set rather than prepend |
| Script never runs | Extension not in the table above | Use `.ps1` on PowerShell or `.sh/.bash/.bashrc` on POSIX |
| Config ignored after a typo | Invalid YAML/schema; command continues without it | Read the `Invalid .agents/bashrc.yml` log |
| `null` leaves an empty value | `null` was quoted as `"null"` | Write an unquoted YAML `null` |
| Personal aliases missing | Aliases belong to the user's login shell | Put portable setup in the workspace script, not personal rc files |

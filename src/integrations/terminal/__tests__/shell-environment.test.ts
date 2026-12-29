import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, it, vi } from "vitest"
import { Logger } from "@/shared/services/Logger"
import { WINDOWS_POWERSHELL_LEGACY_PATH } from "@/utils/shell"
import {
    buildShellEnvironmentCommand,
    buildTerminalInitializationCommand,
    logShellEnvironmentDiagnostics,
    quotePosix,
    ShellEnvironmentConfigLoader,
} from "../shell-environment"

const execFileAsync = promisify(execFile)
const temporaryDirectories: string[] = []

async function createWorkspace(config: string): Promise<string> {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "dline-shell-environment-"))
    temporaryDirectories.push(workspace)
    await mkdir(path.join(workspace, ".agents"), { recursive: true })
    await writeFile(path.join(workspace, ".agents", "bashrc.yml"), config, "utf8")
    return workspace
}

afterEach(async () => {
    vi.restoreAllMocks()
    await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe("ShellEnvironmentConfigLoader", () => {
    it("matches workspace aliases through their canonical path", () => {
        const aliasRoot = path.resolve("aliased-workspace")
        const canonicalRoot = path.resolve("canonical-workspace")
        const loader = new ShellEnvironmentConfigLoader({
            workspaceRoots: [aliasRoot],
            canonicalizePath: (value) => {
                const absolute = path.resolve(value)
                return absolute === aliasRoot || absolute.startsWith(`${aliasRoot}${path.sep}`)
                    ? path.join(canonicalRoot, path.relative(aliasRoot, absolute))
                    : absolute
            },
        })

        assert.equal(loader.resolveWorkspaceRoot(path.join(canonicalRoot, "nested")), aliasRoot)
    })

    it("loads the owning workspace and resolves profile startup, pre, and post settings", async () => {
        const workspace = await createWorkspace(`
version: 1
environment:
  SHARED_VALUE: common
  EXPANDED_PATH: '\${env:BASE_PATH};common'
platforms:
  win32:
    environment:
      SHARED_VALUE: windows
      WINDOWS_ONLY: enabled
    profiles:
      powershell-legacy:
        environment:
          SHARED_VALUE: profile
        startupScripts:
          - ./scripts/setup.ps1
        preCommands:
          - Set-Location '\${workspaceFolder}'
        postCommand: Write-Output '\${env:POST_MARKER}'
`)
        const loader = new ShellEnvironmentConfigLoader({
            workspaceRoots: [workspace],
            platform: "win32",
            environment: { BASE_PATH: "C:\\base", POST_MARKER: "finished" },
        })

        const resolved = await loader.resolve(path.join(workspace, "src"), "powershell-legacy")

        assert.ok(resolved)
        assert.equal(resolved.configPath, path.join(workspace, ".agents", "bashrc.yml"))
        assert.deepEqual(resolved.environment, {
            EXPANDED_PATH: "C:\\base;common",
            SHARED_VALUE: "profile",
            WINDOWS_ONLY: "enabled",
        })
        assert.deepEqual(resolved.startupScripts, [path.join(workspace, "scripts", "setup.ps1")])
        assert.deepEqual(resolved.preCommands, [`Set-Location '${workspace}'`])
        assert.equal(resolved.postCommand, "Write-Output 'finished'")
        assert.ok(resolved.configurationId.length > 0)
    })

    it("reuses a cached resolved configuration while the file signature is unchanged", async () => {
        const workspace = await createWorkspace("version: 1\nenvironment:\n  CACHE_VALUE: stable\n")
        const loader = new ShellEnvironmentConfigLoader({ workspaceRoots: [workspace], platform: "linux" })

        const first = await loader.resolve(workspace, "default")
        const second = await loader.resolve(path.join(workspace, "src"), "default")

        assert.equal(second, first)
        assert.equal(second?.workspaceRoot, workspace)
    })

    it("does not load a project configuration for an external workdirectory", async () => {
        const workspace = await createWorkspace("version: 1\nenvironment:\n  SHOULD_NOT_LOAD: yes\n")
        const external = await mkdtemp(path.join(os.tmpdir(), "dline-shell-external-"))
        temporaryDirectories.push(external)
        const loader = new ShellEnvironmentConfigLoader({ workspaceRoots: [workspace], platform: "win32" })

        assert.equal(await loader.resolve(external, "powershell-legacy"), undefined)
    })

    it("loads the concrete Windows profile when execution uses default", async () => {
        const workspace = await createWorkspace(`
version: 1
platforms:
  win32:
    profiles:
      powershell:
        preCommands:
          - conda activate dline
`)
        const loader = new ShellEnvironmentConfigLoader({ workspaceRoots: [workspace], platform: "win32" })

        assert.deepEqual((await loader.resolve(workspace, "default"))?.preCommands, ["conda activate dline"])
    })

    it("rejects the removed commands field instead of retaining a compatibility alias", async () => {
        const workspace = await createWorkspace(`
version: 1
platforms:
  linux:
    profiles:
      bash:
        commands:
          - echo legacy
`)
        const loader = new ShellEnvironmentConfigLoader({ workspaceRoots: [workspace], platform: "linux" })

        await assert.rejects(loader.resolve(workspace, "bash"), /unsupported field: commands/)
    })

    it("rejects unsupported configuration fields instead of silently ignoring them", async () => {
        const workspace = await createWorkspace("version: 1\nunknown: value\n")
        const loader = new ShellEnvironmentConfigLoader({ workspaceRoots: [workspace], platform: "linux" })

        await assert.rejects(loader.resolve(workspace, "default"), /unknown/)
    })

    it("uses the latest project configuration on the next command", async () => {
        const workspace = await createWorkspace("version: 1\nenvironment:\n  CONFIG_VERSION: first\n")
        const configPath = path.join(workspace, ".agents", "bashrc.yml")
        const loader = new ShellEnvironmentConfigLoader({ workspaceRoots: [workspace], platform: "linux" })
        const first = await loader.resolve(workspace, "default")

        await writeFile(configPath, "version: 1\nenvironment:\n  CONFIG_VERSION: second\n", "utf8")
        const second = await loader.resolve(workspace, "default")

        assert.equal(first?.environment.CONFIG_VERSION, "first")
        assert.equal(second?.environment.CONFIG_VERSION, "second")
        assert.notEqual(first?.configurationId, second?.configurationId)
    })
})

describe("shell environment command builders", () => {
    it("builds startup commands only for scripts compatible with the selected shell", () => {
        const diagnosticsPath = "C:\\Temp\\dline-shell.log"
        const powershell = buildTerminalInitializationCommand(
            ["C:\\setup.ps1", "C:\\vcvars64.bat", "C:\\profile.bashrc"],
            "powershell-legacy",
            diagnosticsPath,
            "win32",
        )
        assert.match(powershell ?? "", /setup\.ps1/)
        assert.match(powershell ?? "", /vcvars64\.bat/)
        assert.match(powershell ?? "", /startupScripts\[2\] failed/)

        const posix = buildTerminalInitializationCommand(
            ["/workspace/profile.bashrc", "/workspace/setup.ps1"],
            "bash",
            "/tmp/dline-shell.log",
            "linux",
        )
        assert.match(posix ?? "", /profile\.bashrc/)
        assert.match(posix ?? "", /startupScripts\[1\] failed/)
    })

    it.each([
        { platform: "win32", profile: "powershell-legacy" },
        { platform: "win32", profile: "powershell-7" },
        { platform: "win32", profile: "cmd" },
        { platform: "win32", profile: "git-bash" },
        { platform: "linux", profile: "bash" },
        { platform: "darwin", profile: "default" },
    ] as const)("leaves an unconfigured $profile command unchanged on $platform", ({ platform, profile }) => {
        for (const command of ["npm test", "", "printf 'first\\n'\nprintf 'last'", "echo done # trailing comment"]) {
            assert.equal(buildShellEnvironmentCommand({ command, diagnosticsPath: "unused.log", platform, profile }), command)
        }
        assert.equal(buildTerminalInitializationCommand([], profile, "unused.log", platform), undefined)
    })

    it("captures the PowerShell user status before postCommand and restores it without terminating the interactive shell", () => {
        const command = buildShellEnvironmentCommand({
            command: "npm test",
            preCommands: ["Initialize-DlineShell"],
            postCommand: "Finalize-DlineShell",
            profile: "powershell-legacy",
            diagnosticsPath: "C:\\Temp\\shell.log",
            platform: "win32",
        })

        assert.ok(command.indexOf("Initialize-DlineShell") < command.indexOf("npm test"))
        assert.ok(command.indexOf("npm test") < command.indexOf("$__dline_exit_code = $LASTEXITCODE"))
        assert.ok(command.indexOf("$__dline_exit_code = $LASTEXITCODE") < command.indexOf("Finalize-DlineShell"))
        assert.ok(command.endsWith('& $env:ComSpec /d /c "exit $__dline_exit_code"'))
    })

    it.runIf(process.platform === "win32")(
        "silences PowerShell setup output, continues after a missing script, runs postCommand, and preserves the user exit code",
        async () => {
            const workspace = await createWorkspace("version: 1\n")
            const startupScript = path.join(workspace, "startup.ps1")
            const batchStartupScript = path.join(workspace, "vcvars64.bat")
            const missingScript = path.join(workspace, "missing.ps1")
            const postMarker = path.join(workspace, "post.txt")
            const diagnosticsPath = path.join(workspace, "diagnostics.log")
            await writeFile(
                startupScript,
                '$env:DLINE_STARTUP_VALUE = "startup-ready"\nWrite-Output "HIDDEN_STARTUP_OUTPUT"\n',
                "utf8",
            )
            await writeFile(
                batchStartupScript,
                "@set DLINE_BATCH_STARTUP_VALUE=batch-ready\r\n@echo HIDDEN_BATCH_OUTPUT\r\n",
                "utf8",
            )
            const command = buildShellEnvironmentCommand({
                command:
                    'Write-Output "VISIBLE:$($env:DLINE_STARTUP_VALUE):$($env:DLINE_BATCH_STARTUP_VALUE):$($env:DLINE_PRE_VALUE)"; & $env:ComSpec /d /c "exit 7"',
                startupScripts: [startupScript, batchStartupScript, missingScript],
                preCommands: ['$env:DLINE_PRE_VALUE = "pre-ready"; Write-Output "HIDDEN_PRE_OUTPUT"'],
                postCommand: `Set-Content -LiteralPath '${postMarker.replaceAll("'", "''")}' -Value 'post-ran'; Write-Output 'HIDDEN_POST_OUTPUT'`,
                profile: "powershell-legacy",
                diagnosticsPath,
                terminateShell: true,
                platform: "win32",
            })

            const failure = await execFileAsync(WINDOWS_POWERSHELL_LEGACY_PATH, [
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                command,
            ]).then(
                () => undefined,
                (error: NodeJS.ErrnoException & { stdout?: string; stderr?: string }) => error,
            )

            assert.ok(failure)
            assert.equal(failure.code, 7)
            assert.match(failure.stdout ?? "", /VISIBLE:startup-ready:batch-ready:pre-ready/)
            assert.doesNotMatch(failure.stdout ?? "", /HIDDEN_/)
            assert.equal((failure.stderr ?? "").trim(), "")
            assert.equal((await readFile(postMarker, "utf8")).trim(), "post-ran")
            assert.match(await readFile(diagnosticsPath, "utf8"), /startupScripts\[2\] failed/)
        },
    )

    it.runIf(process.platform === "win32")(
        "isolates pre-command failures, stderr and the main PowerShell exit code",
        async () => {
            const directory = await mkdtemp(path.join(os.tmpdir(), "dline-pre-command-"))
            temporaryDirectories.push(directory)
            const diagnosticsPath = path.join(directory, "diagnostics.log")
            const command = buildShellEnvironmentCommand({
                command: 'Write-Output "main:$fixture"; & $env:ComSpec /d /c "exit 7"',
                preCommands: [
                    '& $env:ComSpec /d /c "exit 17"',
                    '& $env:ComSpec /d /c "echo benign 1>&2 & exit 0"',
                    "NoSuchDlineCommand_ForTest 'sensitive-argument'",
                    "throw 'sensitive-error'",
                    "Write-Error 'sensitive-error'",
                    "$fixture = 'ok' # trailing comment",
                ],
                postCommand: '& $env:ComSpec /d /c "exit 21"',
                profile: "powershell-legacy",
                platform: "win32",
                diagnosticsPath,
                terminateShell: true,
            })
            const outcome = await execFileAsync(WINDOWS_POWERSHELL_LEGACY_PATH, [
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                command,
            ]).catch((error: { code: number; stdout: string; stderr: string }) => error)
            assert.equal("code" in outcome && outcome.code, 7)
            assert.equal(outcome.stderr.trim(), "")
            assert.deepEqual(outcome.stdout.trim().split(/\r?\n/), ["main:ok"])
            const logger = vi.spyOn(Logger, "error").mockImplementation(() => undefined)
            await logShellEnvironmentDiagnostics(diagnosticsPath)
            assert.deepEqual(
                logger.mock.calls.map(([message]) => message),
                [
                    "[ShellEnvironment] preCommands[0] failed: native exit code 17",
                    "[ShellEnvironment] preCommands[2] failed: command not found",
                    "[ShellEnvironment] preCommands[3] failed: PowerShell OperationStopped",
                    "[ShellEnvironment] preCommands[4] failed: Write-Error",
                ],
            )
        },
    )

    it.runIf(process.platform === "win32").each([0, 7])(
        "restores PowerShell status %i after a failing postCommand on an interactive shell",
        async (exitCode) => {
            const workspace = await createWorkspace("version: 1\n")
            const diagnosticsPath = path.join(workspace, "diagnostics.log")
            const command = buildShellEnvironmentCommand({
                command: `Write-Output 'visible'; & $env:ComSpec /d /c "exit ${exitCode}"`,
                preCommands: ['& $env:ComSpec /d /c "exit 17"'],
                postCommand: "throw 'private post failure'",
                profile: "powershell-legacy",
                platform: "win32",
                diagnosticsPath,
            })
            const outcome = await execFileAsync(WINDOWS_POWERSHELL_LEGACY_PATH, [
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                `${command}; Write-Output "status:$LASTEXITCODE"; exit $LASTEXITCODE`,
            ]).catch((error: { code: number; stdout: string; stderr: string }) => error)

            assert.equal("code" in outcome ? outcome.code : 0, exitCode)
            assert.deepEqual(outcome.stdout.trim().split(/\r?\n/), ["visible", `status:${exitCode}`])
            assert.equal(outcome.stderr, "")
            assert.deepEqual((await readFile(diagnosticsPath, "utf8")).trim().split(/\r?\n/), [
                "preCommands[0] failed: native exit code 17",
                "postCommand failed",
            ])
        },
    )

    const bash = process.platform === "win32" ? process.env.DLINE_TEST_BASH : "/bin/bash"
    it.runIf(bash).each([0, 7])(
        "preserves Bash status %i and visible output across failing startup, pre and post commands",
        async (exitCode) => {
            const workspace = await createWorkspace("version: 1\n")
            const startupScript = path.join(workspace, "startup.sh").replaceAll("\\", "/")
            const missingScript = path.join(workspace, "missing.sh").replaceAll("\\", "/")
            const diagnosticsPath = path.join(workspace, "diagnostics.log").replaceAll("\\", "/")
            const postPath = path.join(workspace, "post.txt").replaceAll("\\", "/")
            await writeFile(startupScript, "export DLINE_STARTUP_VALUE=startup-ready\nprintf hidden-startup\nfalse\n", "utf8")
            const command = buildShellEnvironmentCommand({
                command: `printf 'visible:%s:%s\\n' "$DLINE_STARTUP_VALUE" "$DLINE_PRE_VALUE"; (exit ${exitCode})`,
                startupScripts: [startupScript, missingScript],
                preCommands: ["export DLINE_PRE_VALUE=pre-ready; printf hidden-pre; false"],
                postCommand: `printf hidden-post; printf post-ran > ${quotePosix(postPath)}; (exit 21)`,
                profile: "bash",
                platform: "linux",
                diagnosticsPath,
            })
            const outcome = await execFileAsync(bash!, ["--noprofile", "--norc", "-c", command]).catch(
                (error: { code: number; stdout: string; stderr: string }) => error,
            )

            assert.equal("code" in outcome ? outcome.code : 0, exitCode)
            assert.equal(outcome.stdout, "visible:startup-ready:pre-ready\n")
            assert.equal(outcome.stderr, "")
            assert.equal(await readFile(postPath, "utf8"), "post-ran")
            assert.deepEqual((await readFile(diagnosticsPath, "utf8")).trim().split(/\r?\n/), [
                `startupScripts[0] failed: ${startupScript}`,
                `startupScripts[1] failed: ${missingScript}`,
                "preCommands[0] failed",
                "postCommand failed",
            ])
        },
    )

    it("captures cmd's user errorlevel before postCommand and restores it after diagnostics", () => {
        const command = buildShellEnvironmentCommand({
            command: "npm test",
            startupScripts: ["C:\\missing.cmd"],
            preCommands: ["Initialize-DlineShell"],
            postCommand: "Finalize-DlineShell",
            profile: "cmd",
            platform: "win32",
            diagnosticsPath: "C:\\Temp\\shell.log",
        })
        assert.ok(command.indexOf("Initialize-DlineShell") < command.indexOf("npm test"))
        assert.ok(command.indexOf("npm test") < command.indexOf('set "__dline_exit=!errorlevel!"'))
        assert.ok(command.indexOf('set "__dline_exit=!errorlevel!"') < command.indexOf("Finalize-DlineShell"))
        assert.match(command, /postCommand failed/)
        assert.ok(command.endsWith("exit /b !__dline_exit!"))
    })

    it("writes diagnostics through Logger.error and removes the internal file", async () => {
        const workspace = await createWorkspace("version: 1\n")
        const diagnosticsPath = path.join(workspace, "diagnostics.log")
        await writeFile(diagnosticsPath, "startupScripts[0] failed: missing.ps1\n", "utf8")
        const logger = vi.spyOn(Logger, "error").mockImplementation(() => undefined)

        await logShellEnvironmentDiagnostics(diagnosticsPath)

        assert.ok(logger.mock.calls.some(([message]) => String(message).includes("startupScripts[0] failed")))
        await assert.rejects(access(diagnosticsPath), /ENOENT/)
    })

    it("does not invent a diagnostic when no setup failure file was created", async () => {
        const workspace = await createWorkspace("version: 1\n")
        const logger = vi.spyOn(Logger, "error").mockImplementation(() => undefined)

        await logShellEnvironmentDiagnostics(path.join(workspace, "absent.log"))

        assert.deepEqual(logger.mock.calls, [])
    })
})

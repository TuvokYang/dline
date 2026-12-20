import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { WINDOWS_POWERSHELL_7_PATH, WINDOWS_POWERSHELL_LEGACY_PATH } from "@/utils/shell"
import { quotePosix } from "../shell-environment"

export interface ShellLaunch {
    readonly shell: string
    readonly args: string[]
    readonly cwd: string
    readonly env: NodeJS.ProcessEnv
    readonly useCmd: boolean
}

export type StandbyKind = "posix" | "powershell" | "pwsh" | "windows"

export function standbyKind(shell?: string): StandbyKind {
    if (process.platform !== "win32") return "posix"
    if (!shell || shell === "powershell" || shell === WINDOWS_POWERSHELL_LEGACY_PATH) return "powershell"
    return shell === WINDOWS_POWERSHELL_7_PATH ? "pwsh" : "windows"
}

export const READY = "DLINE_READY\n"

// The first frame is deliberately constant. No workspace environment, profile or
// command can run while waiting for an approved submission. EOF without a full
// frame also ends the process if the extension host disappears.
const powershell = `
[Console]::Out.Write('DLINE_READY' + [char]10)
[Console]::Out.Flush()
$__dline_frame = [Console]::In.ReadToEnd()
if (!$__dline_frame.EndsWith('.')) { exit 125 }
try {
    $__dline_job = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($__dline_frame.TrimEnd('.'))) | ConvertFrom-Json -ErrorAction Stop
    foreach ($__dline_pair in $__dline_job.environment) {
        [Environment]::SetEnvironmentVariable($__dline_pair.name, $__dline_pair.value, 'Process')
    }
    [Environment]::CurrentDirectory = $__dline_job.cwd
    Set-Location -LiteralPath $__dline_job.cwd -ErrorAction Stop
    $__dline_script = [ScriptBlock]::Create($__dline_job.script)
} catch {
    [Console]::Error.WriteLine('Failed to initialize command: ' + $_.Exception.GetType().Name)
    exit 1
}
Remove-Variable __dline_frame, __dline_job, __dline_pair -ErrorAction Ignore
foreach ($__dline_profile in @($PROFILE.AllUsersAllHosts, $PROFILE.AllUsersCurrentHost, $PROFILE.CurrentUserAllHosts, $PROFILE.CurrentUserCurrentHost)) {
    if ([IO.File]::Exists($__dline_profile)) { . $__dline_profile }
}
. $__dline_script
`

// Windows has no POSIX exec. For cmd, Git Bash and WSL, preserve the original
// spawn arguments and let the owned worker inherit both output handles directly.
const windows = `
const { spawn } = require('node:child_process')
process.stdout.write('DLINE_READY\\n')
let frame = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', data => { frame += data })
process.stdin.on('end', () => {
    if (!frame.endsWith('\\n')) process.exit(125)
    const job = JSON.parse(frame)
    const child = spawn(job.useCmd ? 'cmd.exe' : job.shell, job.args, {
        cwd: job.cwd, env: job.env, shell: job.useCmd, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true
    })
    child.once('error', error => { console.error('Shell launch failed:', error.code); process.exitCode = 1 })
    child.once('close', code => { process.exitCode = code ?? 1 })
})
`

export interface ShellStandby {
    readonly child: ChildProcessWithoutNullStreams
    readonly kind: StandbyKind
    frame(launch: ShellLaunch): string | undefined
}

function environmentDelta(initial: NodeJS.ProcessEnv, env: NodeJS.ProcessEnv) {
    return [...new Set([...Object.keys(initial), ...Object.keys(env)])]
        .filter((name) => initial[name] !== env[name])
        .map((name) => ({ name, value: env[name] ?? null }))
}

function commandFrame(kind: StandbyKind, initial: NodeJS.ProcessEnv, launch: ShellLaunch): string | undefined {
    const { shell, args, env } = launch
    if (args.some((arg) => arg.includes("\0")) || launch.cwd.includes("\0")) return undefined
    if (kind === "windows") return `${JSON.stringify(launch)}\n`
    const cwd = resolve(launch.cwd)
    const environment = environmentDelta(initial, env)
    if (environment.some(({ name, value }) => name.includes("\0") || value?.includes("\0"))) return undefined
    if (kind !== "posix") {
        const payload = JSON.stringify({ cwd, environment, script: args[1] })
        return `${Buffer.from(payload).toString("base64")}.`
    }
    // Only the bootstrap reads stdin. The requested login shell replaces it in
    // the same process group, with the same argv and a noninteractive stdin.
    if (environment.some(({ name }) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) return undefined
    const setup = environment.map(({ name, value }) => (value === null ? `unset ${name}` : `export ${name}=${quotePosix(value)}`))
    const invocation = [shell, ...args].map(quotePosix).join(" ")
    return `{\ncd ${quotePosix(cwd)} || exit 1\n${setup.join("\n")}\nexec ${invocation} </dev/null\n}\n`
}

export function startStandby(kind: StandbyKind): ShellStandby {
    const env = { ...process.env }
    delete env.NODE_OPTIONS
    delete env.BASH_ENV
    delete env.ENV
    let executable: string
    let args: string[]
    if (kind === "posix") {
        executable = "/bin/sh"
        args = ["-s"]
    } else if (kind === "windows") {
        executable = process.execPath
        env.ELECTRON_RUN_AS_NODE = "1"
        args = ["-e", windows]
    } else {
        executable = kind === "pwsh" ? WINDOWS_POWERSHELL_7_PATH : WINDOWS_POWERSHELL_LEGACY_PATH
        args = ["-NoLogo", "-NoProfile", "-Command", powershell]
    }
    const child = spawn(executable, args, {
        cwd: dirname(executable),
        env,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: "pipe",
    })
    if (kind === "posix") child.stdin.write("printf 'DLINE_READY\\n'\n")
    return { kind, child, frame: (launch) => commandFrame(kind, env, launch) }
}

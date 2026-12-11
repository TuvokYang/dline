import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs"
import { rm } from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { resolveCliPathFromVSCodeExecutablePath } from "@vscode/test-electron"
import { E2E_RUN_ID } from "./run-context"

/**
 * Filesystem locations that hold the machine state of a single test VS Code launch.
 *
 * Removing {@link portableRoot} removes every persistent side effect of that launch, so callers
 * clean up the root rather than the individual directories below it.
 */
export interface VSCodeLaunchIsolation {
    /** Value passed as `VSCODE_PORTABLE`; owns user data, `argv.json`, and shared data. */
    readonly portableRoot: string
    /** Real VS Code user data path. The Dline output channel log lives under its `logs` directory. */
    readonly userDataDir: string
}

export const E2E_EXTENSIONS_ROOT = path.join(os.tmpdir(), "dline-e2e-extensions", E2E_RUN_ID)
/**
 * Machine temp base that holds every portable root of this run.
 *
 * VS Code serves single-instance IPC through `<user data>/<ipc version>-main.sock` on POSIX, and an
 * `AF_UNIX` path is limited to 108 bytes on Linux and 104 on macOS. A checkout under a long path
 * leaves no room for that socket, and the main process then exits with `listen EINVAL` before any
 * window exists, which Playwright only reports as a closed browser. `/tmp` is short on both POSIX
 * platforms. Windows uses named pipes instead of socket files and keeps the platform temp base.
 */
const E2E_LAUNCH_PARENT =
    process.platform === "win32" ? path.join(os.tmpdir(), "dline-e2e-launch") : path.join("/tmp", "dline-e2e-launch")
/**
 * Short, stable directory name for this run's portable roots.
 *
 * The run id carries registry, shard, run and attempt so artifact and report names stay unique, but
 * repeating it here pushes `<portable root>/<user data>/<ipc version>-main.sock` past the POSIX
 * `sun_path` limit on CI. A digest keeps the directory unique within the temp parent without
 * spending that budget.
 */
const E2E_LAUNCH_DIRECTORY = `r${createHash("sha256").update(E2E_RUN_ID).digest("hex").slice(0, 12)}`
/** Parent of every portable root this run creates for its VS Code launches. */
export const E2E_LAUNCH_ROOT = path.join(E2E_LAUNCH_PARENT, E2E_LAUNCH_DIRECTORY)
/**
 * Fixed-width directory name for one isolated launch.
 *
 * Callers pass a readable label, but label length is caller-controlled and a long one pushes
 * `<portable root>/<user data>/<ipc version>-main.sock` past the POSIX `sun_path` limit. Digesting
 * the label bounds this segment at 16 characters however it is named, and the six random
 * characters `mkdtempSync` appends still keep concurrent launches apart.
 */
function launchDirectoryName(prefix: string): string {
    return `l${createHash("sha256").update(prefix).digest("hex").slice(0, 8)}-`
}
const DLINE_EXTENSION_DIRECTORY_PATTERN = /^tuvokyang(?:dline)?\.dline-/i
/** Socket name sample that covers the `<ipc version>-main.sock` file VS Code writes. */
const VSCODE_SOCKET_NAME_SAMPLE = "999.99-main.sock"

/** `sun_path` capacity; BSD systems, including macOS, reserve four bytes for the terminator. */
function unixSocketPathLimit(platform: NodeJS.Platform): number {
    return platform === "darwin" ? 104 : 108
}

/**
 * Fail before launch when the user data path cannot hold VS Code's IPC socket.
 *
 * An over-long path terminates the Electron main process, so the budget is checked where the
 * portable layout is created and reports the offending path instead of a closed browser.
 */
export function assertUserDataSocketBudget(userDataDir: string, platform: NodeJS.Platform = process.platform): void {
    if (platform === "win32") return

    const socketPath = path.join(userDataDir, VSCODE_SOCKET_NAME_SAMPLE)
    const limit = unixSocketPathLimit(platform)
    const size = Buffer.byteLength(socketPath)
    if (size <= limit) return

    throw new Error(
        `VS Code cannot create its IPC socket: ${socketPath} needs ${size} bytes but a UNIX socket path allows ${limit}`,
    )
}
export const E2E_VSIX_INSTALL_TIMEOUT_MS = 120_000
const INSTALL_DIAGNOSTIC_LIMIT = 4_000
const PACKAGED_E2E_LIFECYCLES = new Set(["test:e2e", "test:e2e:optimal", "test:e2e:pressure"])
type PackagedE2EEnvironment = Partial<
    Pick<NodeJS.ProcessEnv, "DLINE_E2E_INSTALL_VSIX" | "DLINE_E2E_VSIX_PATH" | "npm_lifecycle_event">
>

export interface VSCodeExtensionInstallInvocation {
    readonly command: string
    readonly args: readonly string[]
    readonly environment?: NodeJS.ProcessEnv
    readonly timeoutMs: number
}

function trimInstallDiagnostic(value: string | null | undefined): string {
    const diagnostic = value?.trim() ?? ""
    return diagnostic.length <= INSTALL_DIAGNOSTIC_LIMIT ? diagnostic : diagnostic.slice(-INSTALL_DIAGNOSTIC_LIMIT)
}

function hasInstalledDlineVsix(extensionsDir: string): boolean {
    if (!existsSync(extensionsDir)) return false
    return readdirSync(extensionsDir, { withFileTypes: true }).some(
        (entry) => entry.isDirectory() && DLINE_EXTENSION_DIRECTORY_PATTERN.test(entry.name),
    )
}

/** Whether the current npm lifecycle builds the packaged VSIX before running Playwright. */
export function shouldPreinstallDlineVsix(environment: PackagedE2EEnvironment = process.env): boolean {
    if (environment.DLINE_E2E_INSTALL_VSIX?.trim() === "1") return true
    return PACKAGED_E2E_LIFECYCLES.has(environment.npm_lifecycle_event?.trim() ?? "")
}

/** Resolve the exact packaged artifact; relative overrides are rooted at the checkout, never the caller cwd. */
export function resolveDlineVsixPath(codebaseRoot: string, environment: PackagedE2EEnvironment = process.env): string {
    const configured = environment.DLINE_E2E_VSIX_PATH?.trim()
    if (!configured) return path.join(codebaseRoot, "dist", "e2e.vsix")
    return path.isAbsolute(configured) ? path.normalize(configured) : path.resolve(codebaseRoot, configured)
}

/**
 * Select the extension directory slot for one Playwright worker.
 *
 * Full packaged runs reuse `parallelIndex` because Playwright preserves it when a failed worker is
 * replaced. Ordinary focused runs retain `workerIndex` so their on-demand directories stay unique.
 */
export function resolveWorkerExtensionsSlot(
    workerIndex: number,
    parallelIndex: number,
    environment: PackagedE2EEnvironment = process.env,
): number {
    return shouldPreinstallDlineVsix(environment) ? parallelIndex : workerIndex
}

/**
 * Keep a test window rendering at full rate when it is covered, unfocused or
 * behind another test's window.
 *
 * Chromium otherwise throttles animation frames and timers to about once a
 * second, which starves every frame-sampled measurement and stalls
 * Playwright's actionability checks. Playwright passes the same switches when
 * it launches Chromium itself; it does not when it launches Electron.
 */
export const FULL_RATE_RENDERING_ARGUMENTS: readonly string[] = [
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--disable-background-timer-throttling",
]

/**
 * Build launch arguments that select exactly one extension source.
 *
 * Packaged runs load the VSIX from the isolated extension directory. Source runs disable installed
 * extensions and load the checkout through `--extensionDevelopmentPath` instead.
 */
export function createVSCodeExtensionLaunchArguments(extensionsDir: string, extensionDevelopmentPath?: string): string[] {
    return [
        ...(extensionDevelopmentPath ? ["--disable-extensions"] : []),
        `--extensions-dir=${extensionsDir}`,
        ...(extensionDevelopmentPath ? [`--extensionDevelopmentPath=${extensionDevelopmentPath}`] : []),
    ]
}

/** Build the isolated arguments shared by every VS Code CLI installation path. */
export function createVSCodeExtensionInstallArguments(extensionsDir: string, vsixPath: string): string[] {
    return [
        `--extensions-dir=${extensionsDir}`,
        `--user-data-dir=${path.join(extensionsDir, ".install-user-data")}`,
        "--force",
        "--install-extension",
        vsixPath,
    ]
}

function resolveWindowsCliScriptPath(executablePath: string): string {
    const installDirectory = path.dirname(executablePath)
    const relativeCliPath = path.join("resources", "app", "out", "cli.js")
    const directCliPath = path.join(installDirectory, relativeCliPath)
    if (existsSync(directCliPath)) return directCliPath

    for (const entry of readdirSync(installDirectory, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[0-9a-f]{10}$/i.test(entry.name)) continue
        const candidate = path.join(installDirectory, entry.name, relativeCliPath)
        if (existsSync(candidate)) return candidate
    }
    throw new Error(`Unable to locate the VS Code CLI script beside ${executablePath}`)
}

/**
 * Build the isolated VS Code CLI invocation used to install the packaged E2E extension.
 *
 * Installing before the GUI starts avoids the reload-required state produced when
 * `--install-extension` is passed to the same process that is expected to host the Webview.
 */
export function createVSCodeExtensionInstallInvocation(
    executablePath: string,
    extensionsDir: string,
    vsixPath: string,
): VSCodeExtensionInstallInvocation {
    const installArgs = createVSCodeExtensionInstallArguments(extensionsDir, vsixPath)
    if (process.platform === "win32") {
        return {
            command: executablePath,
            args: [resolveWindowsCliScriptPath(executablePath), ...installArgs],
            environment: { ...process.env, ELECTRON_RUN_AS_NODE: "1", VSCODE_DEV: "" },
            timeoutMs: E2E_VSIX_INSTALL_TIMEOUT_MS,
        }
    }
    return {
        command: resolveCliPathFromVSCodeExecutablePath(executablePath),
        args: installArgs,
        timeoutMs: E2E_VSIX_INSTALL_TIMEOUT_MS,
    }
}

/**
 * Install the packaged Dline VSIX into one worker-owned extension directory before launch.
 *
 * The operation is synchronous by design: each Playwright worker prepares its isolated
 * directory once, and multi-instance launches must not race while unpacking the same VSIX.
 */
export function ensureDlineVsixInstalled(executablePath: string, extensionsDir: string, vsixPath: string): void {
    if (hasInstalledDlineVsix(extensionsDir)) return

    const invocation = createVSCodeExtensionInstallInvocation(executablePath, extensionsDir, vsixPath)
    const result = spawnSync(invocation.command, [...invocation.args], {
        encoding: "utf8",
        env: invocation.environment,
        timeout: invocation.timeoutMs,
        windowsHide: true,
    })
    const diagnostic = [trimInstallDiagnostic(result.stderr), trimInstallDiagnostic(result.stdout)].filter(Boolean).join("\n")

    if (result.error) {
        throw new Error(`Failed to install the Dline E2E VSIX: ${diagnostic || result.error.message}`, {
            cause: result.error,
        })
    }
    if (result.status !== 0) {
        throw new Error(`Dline E2E VSIX installer exited with status ${result.status}: ${diagnostic || "no output"}`)
    }
    if (!hasInstalledDlineVsix(extensionsDir)) {
        throw new Error(`Dline E2E VSIX installer completed without creating an extension under ${extensionsDir}`)
    }
}

/**
 * Create the per-launch portable layout for one VS Code instance.
 *
 * Portable mode is what keeps a test launch out of machine-global state. On Windows and Linux VS
 * Code re-registers itself as the `vscode://` protocol handler on every startup unless it detects
 * portable mode, which would otherwise point the developer's protocol handler at the downloaded
 * test build. Detection requires the portable directory to already exist when the process starts,
 * so the layout is created eagerly here.
 *
 * The `tmp` subdirectory is deliberately not created: VS Code redirects `TMP`/`TEMP` to it when
 * present, which would move temporary files that tests and mocked tooling rely on.
 *
 * Every root is created beneath {@link E2E_LAUNCH_ROOT}, whose short POSIX temp path leaves room
 * for the IPC socket VS Code derives from `user-data`.
 */
export function createLaunchIsolation(prefix: string): VSCodeLaunchIsolation {
    mkdirSync(E2E_LAUNCH_ROOT, { recursive: true })
    const portableRoot = mkdtempSync(path.join(E2E_LAUNCH_ROOT, launchDirectoryName(prefix)))
    const userDataDir = path.join(portableRoot, "user-data")
    mkdirSync(userDataDir, { recursive: true })
    assertUserDataSocketBudget(userDataDir)
    return { portableRoot, userDataDir }
}

/** Remove an owned portable profile after its Electron host has exited. */
export async function disposeLaunchIsolation({ portableRoot }: VSCodeLaunchIsolation): Promise<void> {
    // Crashpad can briefly retain its last report after Electron exits on Windows.
    // Keep the retry window bounded (9s of linear backoff on Windows) and surface persistent locks.
    await rm(portableRoot, {
        recursive: true,
        force: true,
        maxRetries: 9,
        retryDelay: process.platform === "win32" ? 200 : 80,
    })
}

/**
 * Create the extension host storage shared by every launch of one worker slot.
 *
 * The extension under test is installed once per slot and reused by later launches. Sharing at
 * slot scope keeps concurrent workers off a single directory, while allowing a replacement worker
 * in a packaged full run to reuse the preinstalled directory for its stable `parallelIndex`.
 */
export function createWorkerExtensionsDir(workerSlot: number): string {
    const extensionsDir = path.join(E2E_EXTENSIONS_ROOT, `worker-${workerSlot}`)
    mkdirSync(extensionsDir, { recursive: true })
    return extensionsDir
}

/** Environment entries that activate portable mode for one launch. */
export function portableEnvironment(isolation: VSCodeLaunchIsolation): Record<string, string> {
    return { VSCODE_PORTABLE: isolation.portableRoot }
}

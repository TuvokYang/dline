import { type ChildProcess, type SpawnOptionsWithoutStdio, spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { AntigravityAcpLaunchConfig, AntigravityBinaryProbeResult } from "./types"

/** Minimum CLI release with the session/request_permission deduplication fix. */
export const MIN_ANTIGRAVITY_CLI_VERSION = "1.5.5"

const UNSAFE_SHELL_METACHARACTERS = /[;&|`$<>()\r\n]/
const UNSAFE_CMD_WRAPPER_CHARS = /[&|<>^()%!"\r\n]/

/** Parse a semantic version string (major.minor.patch) from `agy --version` output. */
export function parseCliVersion(output: string): string | undefined {
    const match = output.match(/(\d+)\.(\d+)\.(\d+)/)
    if (!match) return undefined
    return `${match[1]}.${match[2]}.${match[3]}`
}

/** Compare two X.Y.Z semver strings. Returns -1, 0, or 1. */
export function compareSemver(a: string, b: string): number {
    const parse = (value: string): [number, number, number] => {
        const parts = value.split(".").map((part) => Number.parseInt(part, 10))
        return [parts[0] || 0, parts[1] || 0, parts[2] || 0]
    }
    const [aMaj, aMin, aPatch] = parse(a)
    const [bMaj, bMin, bPatch] = parse(b)
    if (aMaj !== bMaj) return aMaj < bMaj ? -1 : 1
    if (aMin !== bMin) return aMin < bMin ? -1 : 1
    if (aPatch !== bPatch) return aPatch < bPatch ? -1 : 1
    return 0
}

/** Environment/platform overrides used when resolving default Antigravity binary locations. */
export interface BinarySearchOptions {
    readonly platform?: NodeJS.Platform
    readonly env?: NodeJS.ProcessEnv
    readonly homeDir?: string
}

/** Expand a leading `~`, `~/`, or `~\\` home-directory prefix. */
export function expandHomePath(inputPath: string, homeDir: string = os.homedir()): string {
    if (inputPath === "~") {
        return homeDir
    }
    if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
        const segments = inputPath
            .slice(2)
            .split(/[\\/]+/)
            .filter(Boolean)
        return path.join(homeDir, ...segments)
    }
    return inputPath
}

function unwrapOuterQuotes(value: string): string {
    if (value.length >= 2) {
        const first = value[0]
        const last = value[value.length - 1]
        if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
            return value.slice(1, -1).trim()
        }
    }
    return value
}

/** Reject obviously unsafe custom binary paths containing shell control characters. */
export function validateBinaryPath(inputPath: string): { valid: boolean; normalized?: string; error?: string } {
    const unwrapped = unwrapOuterQuotes(inputPath.trim())
    if (!unwrapped) {
        return { valid: false, error: "Antigravity CLI path cannot be empty." }
    }
    if (UNSAFE_SHELL_METACHARACTERS.test(unwrapped)) {
        return { valid: false, error: "Antigravity CLI path contains disallowed shell characters." }
    }
    return { valid: true, normalized: unwrapped }
}

function isExecutableFile(candidatePath: string, platform: NodeJS.Platform = process.platform): boolean {
    try {
        const stat = fs.statSync(candidatePath)
        if (!stat.isFile()) return false
        if (platform !== "win32") {
            fs.accessSync(candidatePath, fs.constants.X_OK)
        }
        return true
    } catch {
        return false
    }
}

/**
 * Build an ordered, deduplicated list of directories to search for the `agy` executable
 * across PATH, `~/.gemini/bin`, official CLI install locations, and Antigravity client paths.
 */
export function getAntigravityBinarySearchDirectories(options: BinarySearchOptions = {}): string[] {
    const platform = options.platform ?? process.platform
    const env = options.env ?? process.env
    const home = options.homeDir ?? os.homedir()
    const pathApi = platform === "win32" ? path.win32 : path.posix

    const rawDirs: string[] = []
    const envPath = env.PATH || env.Path || env.path || ""
    for (const entry of envPath.split(pathApi.delimiter)) {
        const cleaned = entry
            .trim()
            .replace(/^"(.*)"$/, "$1")
            .trim()
        if (cleaned) rawDirs.push(cleaned)
    }

    // Cross-platform user CLI, Gemini, and Antigravity bin locations.
    rawDirs.push(
        pathApi.join(home, ".gemini", "bin"),
        pathApi.join(home, ".gemini", "antigravity", "bin"),
        pathApi.join(home, ".gemini", "antigravity-cli", "bin"),
        pathApi.join(home, ".antigravity", "bin"),
        pathApi.join(home, ".local", "bin"),
    )

    if (platform === "win32") {
        const localAppData = env.LOCALAPPDATA || pathApi.join(home, "AppData", "Local")
        const appData = env.APPDATA || pathApi.join(home, "AppData", "Roaming")
        const programFiles = env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files"
        const programFilesX86 = env["ProgramFiles(x86)"]

        rawDirs.push(
            pathApi.join(localAppData, "agy", "bin"),
            pathApi.join(localAppData, "Antigravity", "bin"),
            pathApi.join(localAppData, "Antigravity", "resources", "app", "bin"),
            pathApi.join(localAppData, "Programs", "Antigravity", "bin"),
            pathApi.join(localAppData, "Programs", "Antigravity", "resources", "app", "bin"),
            pathApi.join(localAppData, "Programs", "Antigravity"),
            pathApi.join(localAppData, "Programs", "Google Antigravity", "bin"),
            pathApi.join(localAppData, "Programs", "Google Antigravity", "resources", "app", "bin"),
            pathApi.join(localAppData, "Google", "Antigravity", "bin"),
            pathApi.join(localAppData, "Google", "Antigravity", "resources", "app", "bin"),
            pathApi.join(programFiles, "Antigravity", "bin"),
            pathApi.join(programFiles, "Antigravity", "resources", "app", "bin"),
            pathApi.join(programFiles, "Google", "Antigravity", "bin"),
            pathApi.join(programFiles, "Google", "Antigravity", "resources", "app", "bin"),
        )
        if (programFilesX86) {
            rawDirs.push(
                pathApi.join(programFilesX86, "Antigravity", "bin"),
                pathApi.join(programFilesX86, "Google", "Antigravity", "bin"),
            )
        }
        rawDirs.push(
            pathApi.join(localAppData, "Microsoft", "WinGet", "Links"),
            pathApi.join(home, "scoop", "shims"),
            pathApi.join(appData, "npm"),
        )
    } else if (platform === "darwin") {
        rawDirs.push(
            "/Applications/Antigravity.app/Contents/Resources/app/bin",
            "/Applications/Antigravity.app/Contents/MacOS",
            pathApi.join(home, "Applications", "Antigravity.app", "Contents", "Resources", "app", "bin"),
            pathApi.join(home, "Applications", "Antigravity.app", "Contents", "MacOS"),
            "/opt/homebrew/bin",
            "/usr/local/bin",
        )
    } else {
        rawDirs.push(
            "/usr/local/bin",
            "/usr/bin",
            "/opt/antigravity/bin",
            "/opt/Antigravity/resources/app/bin",
            "/usr/share/antigravity/bin",
            "/usr/share/antigravity/resources/app/bin",
            "/snap/bin",
        )
    }

    const seen = new Set<string>()
    const deduped: string[] = []
    for (const dir of rawDirs) {
        const normalized = pathApi.normalize(dir)
        const trimmedRootSafe = normalized.replace(/([^:\\/])[\\/]+$/, "$1")
        const key = platform === "win32" ? trimmedRootSafe.toLowerCase() : trimmedRootSafe
        if (seen.has(key)) continue
        seen.add(key)
        deduped.push(dir)
    }
    return deduped
}

function candidateFilenames(platform: NodeJS.Platform = process.platform): string[] {
    if (platform === "win32") {
        return ["agy.exe", "agy.cmd", "agy.bat"]
    }
    return ["agy"]
}

/**
 * Resolve the `agy` executable path without launching a login shell.
 * Supports explicit custom paths (including `~` prefixes, directories, and `.mjs` test fixtures).
 */
export function resolveAntigravityBinary(
    customPath?: string,
    options: BinarySearchOptions = {},
): { found: boolean; binaryPath?: string; error?: string } {
    const platform = options.platform ?? process.platform
    const env = options.env ?? process.env
    const homeDir = options.homeDir ?? os.homedir()
    const override = customPath?.trim() || env.DLINE_ANTIGRAVITY_BIN?.trim()
    const filenames = candidateFilenames(platform)

    if (override) {
        const validation = validateBinaryPath(override)
        if (!validation.valid || !validation.normalized) {
            return { found: false, error: validation.error }
        }
        const expanded = expandHomePath(validation.normalized, homeDir)
        const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(expanded)
        try {
            const stat = fs.statSync(resolved)
            if (stat.isFile()) {
                return { found: true, binaryPath: resolved }
            }
            if (stat.isDirectory()) {
                for (const filename of filenames) {
                    const candidate = path.join(resolved, filename)
                    if (isExecutableFile(candidate, platform)) {
                        return { found: true, binaryPath: candidate }
                    }
                }
                return {
                    found: false,
                    error: `Antigravity CLI executable ("agy") not found in directory "${resolved}".`,
                }
            }
            return { found: false, error: `Antigravity CLI not found at "${resolved}".` }
        } catch {
            return { found: false, error: `Antigravity CLI not found at "${resolved}".` }
        }
    }

    for (const dir of getAntigravityBinarySearchDirectories({ platform, env, homeDir })) {
        for (const filename of filenames) {
            const candidate = path.join(dir, filename)
            if (isExecutableFile(candidate, platform)) {
                return { found: true, binaryPath: candidate }
            }
        }
    }

    const defaultLocationHint =
        platform === "win32"
            ? "~\\.gemini\\bin, %LOCALAPPDATA%\\agy\\bin, Antigravity client folders"
            : "~/.gemini/bin, ~/.local/bin, Antigravity client folders"

    return {
        found: false,
        error: `Antigravity CLI ("agy") was not found in PATH or default install locations (${defaultLocationHint}). Install Antigravity CLI >= 1.5.5 or set a custom binary path.`,
    }
}

/**
 * Spawn an executable directly (`shell: false`).
 * Supports `.mjs` fixtures (run via `process.execPath`) and Windows `.cmd`/`.bat` shims safely.
 */
export function spawnAntigravityProcess(
    binaryPath: string,
    args: readonly string[],
    options: Omit<SpawnOptionsWithoutStdio, "shell">,
): ChildProcess {
    if (binaryPath.toLowerCase().endsWith(".mjs")) {
        return spawn(process.execPath, [binaryPath, ...args], {
            ...options,
            shell: false,
            windowsHide: true,
        })
    }

    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(binaryPath)) {
        const allTokens = [binaryPath, ...args]
        for (const token of allTokens) {
            if (UNSAFE_CMD_WRAPPER_CHARS.test(token)) {
                throw new Error("Refusing to invoke batch shim with unsafe characters.")
            }
        }
        const comspec = process.env.ComSpec || "cmd.exe"
        const quoted = allTokens.map((token) => (/\s/.test(token) ? `"${token}"` : token)).join(" ")
        return spawn(comspec, ["/d", "/s", "/c", `"${quoted}"`], {
            ...options,
            shell: false,
            windowsHide: true,
            windowsVerbatimArguments: true,
        })
    }

    return spawn(binaryPath, [...args], {
        ...options,
        shell: false,
        windowsHide: true,
    })
}

/** Build validated `agy acp` CLI flags. Never enables `--dangerously-skip-permissions`. */
export function buildAcpLaunchArgs(config: AntigravityAcpLaunchConfig): string[] {
    const args: string[] = ["acp"]
    if (config.enableSandbox) {
        args.push("--sandbox")
    }
    if (config.disableTelemetry !== false) {
        args.push("--disable-telemetry")
    }
    if (config.includeDefaultCustomizations === false) {
        args.push("--include-default-customizations=false")
    }
    const agentName = config.agentName?.trim()
    if (agentName) {
        args.push("--agent", agentName)
    }
    if (config.additionalDirectories?.length) {
        for (const dir of config.additionalDirectories) {
            if (dir.trim()) {
                args.push("--add-dir", dir)
            }
        }
    }
    return args
}

/** Probe whether `agy` exists and meets the minimum ACP reliability version (`>= 1.5.5`). */
export async function probeAntigravityBinary(customPath?: string, timeoutMs = 5000): Promise<AntigravityBinaryProbeResult> {
    const resolved = resolveAntigravityBinary(customPath)
    if (!resolved.found || !resolved.binaryPath) {
        return {
            found: false,
            meetsMinVersion: false,
            error: resolved.error,
        }
    }

    const binaryPath = resolved.binaryPath
    return await new Promise<AntigravityBinaryProbeResult>((resolve) => {
        let stdout = ""
        let stderr = ""
        let settled = false

        let child: ChildProcess
        try {
            child = spawnAntigravityProcess(binaryPath, ["--version"], {
                cwd: os.tmpdir(),
                env: process.env,
            })
        } catch (error) {
            resolve({
                found: false,
                binaryPath,
                meetsMinVersion: false,
                error: error instanceof Error ? error.message : String(error),
            })
            return
        }

        const timer = setTimeout(() => {
            if (settled) return
            settled = true
            void terminateProcessTree(child)
            resolve({
                found: true,
                binaryPath,
                meetsMinVersion: false,
                error: `Timed out running "${binaryPath} --version" after ${timeoutMs}ms.`,
            })
        }, timeoutMs)
        timer.unref?.()

        child.stdout?.on("data", (chunk: Buffer) => {
            if (stdout.length < 4096) stdout += chunk.toString("utf8")
        })
        child.stderr?.on("data", (chunk: Buffer) => {
            if (stderr.length < 4096) stderr += chunk.toString("utf8")
        })

        child.on("error", (error) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve({
                found: false,
                binaryPath,
                meetsMinVersion: false,
                error: error.message,
            })
        })

        child.on("close", (code) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (code !== 0) {
                resolve({
                    found: true,
                    binaryPath,
                    meetsMinVersion: false,
                    error: stderr.trim() || `"agy --version" exited with code ${code ?? "unknown"}.`,
                })
                return
            }
            const version = parseCliVersion(`${stdout}\n${stderr}`)
            if (!version) {
                resolve({
                    found: true,
                    binaryPath,
                    meetsMinVersion: false,
                    error: `Unable to parse Antigravity CLI version from "${stdout.trim()}".`,
                })
                return
            }
            const meetsMinVersion = compareSemver(version, MIN_ANTIGRAVITY_CLI_VERSION) >= 0
            resolve({
                found: true,
                binaryPath,
                version,
                meetsMinVersion,
                error: meetsMinVersion
                    ? undefined
                    : `Antigravity CLI v${version} is too old for reliable ACP operation; upgrade to >= ${MIN_ANTIGRAVITY_CLI_VERSION}.`,
            })
        })
    })
}

/** Terminate a spawned ACP process and any descendant processes without external dependencies. */
export async function terminateProcessTree(child: ChildProcess | undefined): Promise<void> {
    if (!child || child.exitCode !== null || child.killed) {
        return
    }
    const pid = child.pid
    if (!pid) {
        return
    }

    if (process.platform === "win32") {
        await new Promise<void>((resolve) => {
            try {
                const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
                    windowsHide: true,
                    stdio: "ignore",
                })
                killer.on("error", () => resolve())
                killer.on("close", () => resolve())
            } catch {
                try {
                    child.kill()
                } catch {
                    // Already terminated.
                }
                resolve()
            }
        })
        return
    }

    try {
        child.kill("SIGTERM")
    } catch {
        return
    }

    await new Promise<void>((resolve) => {
        if (child.exitCode !== null) {
            resolve()
            return
        }
        const onExit = () => {
            clearTimeout(forceTimer)
            resolve()
        }
        const forceTimer = setTimeout(() => {
            child.off("exit", onExit)
            if (child.exitCode === null) {
                try {
                    child.kill("SIGKILL")
                } catch {
                    // Ignore already exited process.
                }
            }
            resolve()
        }, 500)
        forceTimer.unref?.()
        child.once("exit", onExit)
    })
}

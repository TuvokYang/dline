import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { AntigravityAuthStatus } from "@shared/proto/dline/account"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
    ANTIGRAVITY_PROVIDER_AGENT_NAME,
    AntigravityAcpAuthManager,
    AntigravityAcpProcessPool,
    applyAcpThoughtLevel,
    buildAcpLaunchArgs,
    compareSemver,
    ensureAntigravityProviderWorkspace,
    expandHomePath,
    extractAcpPromptUsage,
    extractModelsFromConfigOptions,
    extractPerModelEffortLevels,
    extractThoughtLevelFromConfigOptions,
    getAntigravityBinarySearchDirectories,
    parseCliVersion,
    probeAntigravityBinary,
    resolveAntigravityBinary,
    sanitizeAcpText,
    supportsAcpSystemPromptAppend,
    validateBinaryPath,
} from "../index"

const FAKE_SERVER_PATH = path.resolve(__dirname, "fixtures/fake-acp-server.mjs")

describe("antigravity-acp binary, version, and auth manager", () => {
    const savedEnv = { ...process.env }
    const createdTempDirs: string[] = []

    function createTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
        createdTempDirs.push(dir)
        return dir
    }

    afterEach(() => {
        process.env = { ...savedEnv }
        while (createdTempDirs.length > 0) {
            const dir = createdTempDirs.pop()
            if (dir) {
                fs.rmSync(dir, { recursive: true, force: true })
            }
        }
    })

    it("parses and compares semver strings reliably", () => {
        expect(parseCliVersion("agy 1.6.2 (commit abc)")).toBe("1.6.2")
        expect(compareSemver("1.5.4", "1.5.5")).toBe(-1)
        expect(compareSemver("1.5.5", "1.5.5")).toBe(0)
        expect(compareSemver("1.10.0", "1.5.5")).toBe(1)
    })

    it("rejects shell metacharacters in custom binary paths and omits dangerous flags", () => {
        expect(validateBinaryPath("/usr/local/bin/agy; rm -rf /").valid).toBe(false)
        expect(validateBinaryPath("C:\\Program Files\\Antigravity\\agy.exe").valid).toBe(true)

        const args = buildAcpLaunchArgs({
            mode: "delegated_subagent",
            cwd: process.cwd(),
            additionalDirectories: ["/tmp/extra"],
            agentName: "reviewer",
            enableSandbox: true,
            disableTelemetry: true,
        })
        expect(args).toEqual(["acp", "--sandbox", "--disable-telemetry", "--agent", "reviewer", "--add-dir", "/tmp/extra"])
        expect(args).not.toContain("--dangerously-skip-permissions")

        expect(buildAcpLaunchArgs({ mode: "provider", cwd: process.cwd() })).toEqual(["acp", "--disable-telemetry"])
        expect(buildAcpLaunchArgs({ mode: "provider", cwd: process.cwd(), disableTelemetry: false })).toEqual(["acp"])
        expect(
            buildAcpLaunchArgs({
                mode: "provider",
                cwd: process.cwd(),
                includeDefaultCustomizations: false,
            }),
        ).toEqual(["acp", "--disable-telemetry", "--include-default-customizations=false"])
        expect(
            buildAcpLaunchArgs({
                mode: "provider",
                cwd: process.cwd(),
                includeDefaultCustomizations: true,
            }),
        ).toEqual(["acp", "--disable-telemetry"])
    })

    it("probes missing, outdated (<1.5.5), and supported (>=1.5.5) binaries", async () => {
        const missing = await probeAntigravityBinary(path.join(os.tmpdir(), "nonexistent-agy-bin"))
        expect(missing.found).toBe(false)
        expect(missing.meetsMinVersion).toBe(false)

        process.env.FAKE_AGY_VERSION = "1.5.4"
        const oldProbe = await probeAntigravityBinary(FAKE_SERVER_PATH)
        expect(oldProbe.found).toBe(true)
        expect(oldProbe.version).toBe("1.5.4")
        expect(oldProbe.meetsMinVersion).toBe(false)

        process.env.FAKE_AGY_VERSION = "1.6.0"
        const okProbe = await probeAntigravityBinary(FAKE_SERVER_PATH)
        expect(okProbe.found).toBe(true)
        expect(okProbe.version).toBe("1.6.0")
        expect(okProbe.meetsMinVersion).toBe(true)
    })

    it("detects signed-in, signed-out, and keyring-locked states over real ACP", async () => {
        const authManager = new AntigravityAcpAuthManager({
            isRemoteSession: () => false,
            openAuthTerminal: vi.fn(async () => true),
        })

        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"
        const signedIn = await authManager.getAuthStatus({ binaryPath: FAKE_SERVER_PATH })
        expect(signedIn.status).toBe(AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN)
        expect(signedIn.cliVersion).toBe("1.6.0")

        process.env.FAKE_AGY_SCENARIO = "auth_required_terminal"
        const signedOut = await authManager.getAuthStatus({ binaryPath: FAKE_SERVER_PATH })
        expect(signedOut.status).toBe(AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_OUT)
        expect(signedOut.supportsTerminalAuth).toBe(true)

        process.env.FAKE_AGY_SCENARIO = "keyring_locked"
        const keyringLocked = await authManager.getAuthStatus({ binaryPath: FAKE_SERVER_PATH })
        expect(keyringLocked.status).toBe(AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_KEYRING_LOCKED)
    })

    it("handles desktop agent auth and remote/terminal sign-in with closed-terminal callback", async () => {
        let capturedCloseCallback: (() => void | Promise<void>) | undefined
        const openAuthTerminal = vi.fn(async (req) => {
            capturedCloseCallback = req.onDidClose
            return true
        })

        // 1. Desktop agent auth succeeds via ACP `authenticate`
        const desktopAuth = new AntigravityAcpAuthManager({
            isRemoteSession: () => false,
            openAuthTerminal,
        })
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "auth_required_agent"
        const desktopChanged = vi.fn()
        const desktopRes = await desktopAuth.startSignIn({
            binaryPath: FAKE_SERVER_PATH,
            onAuthChanged: desktopChanged,
        })
        expect(desktopRes.status).toBe(AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN)
        expect(desktopRes.openedTerminal).toBe(false)
        expect(desktopChanged).toHaveBeenCalledTimes(1)
        expect(openAuthTerminal).not.toHaveBeenCalled()

        // 2. Remote session forces terminal flow with direct shellArgs (`acp`, `--login`)
        const remoteAuth = new AntigravityAcpAuthManager({
            isRemoteSession: () => true,
            openAuthTerminal,
        })
        process.env.FAKE_AGY_SCENARIO = "auth_required_terminal"
        const remoteChanged = vi.fn()
        const remoteRes = await remoteAuth.startSignIn({
            binaryPath: FAKE_SERVER_PATH,
            onAuthChanged: remoteChanged,
        })
        expect(remoteRes.openedTerminal).toBe(true)
        expect(openAuthTerminal).toHaveBeenCalledWith(
            expect.objectContaining({
                shellPath: FAKE_SERVER_PATH,
                shellArgs: ["acp", "--login"],
            }),
        )
        await capturedCloseCallback?.()
        expect(remoteChanged).toHaveBeenCalledTimes(1)
    })

    it("extracts grouped/flat models and redacts sensitive tokens from diagnostics", () => {
        const flatExtracted = extractModelsFromConfigOptions([
            {
                type: "select",
                id: "model",
                name: "Model",
                category: "model",
                currentValue: "gemini-2.5-pro",
                options: [{ value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
            },
        ])
        expect(flatExtracted.configId).toBe("model")
        expect(flatExtracted.models.map((m) => m.id)).toEqual(["gemini-2.5-pro"])

        const groupedExtracted = extractModelsFromConfigOptions([
            {
                type: "select",
                id: "model",
                name: "Model",
                category: "model",
                currentValue: "gemini-2.5-flash",
                options: [
                    {
                        group: "fast",
                        name: "Fast",
                        options: [{ value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" }],
                    },
                ],
            },
        ])
        expect(groupedExtracted.configId).toBe("model")
        expect(groupedExtracted.models.map((m) => m.id)).toEqual(["gemini-2.5-flash"])

        const cleaned = sanitizeAcpText("Authorization: Bearer ya29.secret_tok access_token=abc&code=xyz AIzaSyDummyKey123456")
        expect(cleaned).not.toContain("secret_tok")
        expect(cleaned).not.toContain("abc")
        expect(cleaned).not.toContain("xyz")
        expect(cleaned).not.toContain("AIzaSyDummyKey123456")
    })

    it("includes ~/.gemini/bin, client paths, and unquoted deduplicated PATH entries in default search directories", () => {
        const winDirs = getAntigravityBinarySearchDirectories({
            platform: "win32",
            homeDir: "C:\\Users\\Tester",
            env: {
                PATH: '"C:\\Custom\\Bin";C:\\Users\\Tester\\.gemini\\bin;C:\\Users\\Tester\\.gemini\\bin\\',
                LOCALAPPDATA: "C:\\Users\\Tester\\AppData\\Local",
                APPDATA: "C:\\Users\\Tester\\AppData\\Roaming",
                ProgramFiles: "C:\\Program Files",
            },
        })
        expect(winDirs[0]).toBe("C:\\Custom\\Bin")
        expect(winDirs.filter((dir) => dir.toLowerCase().includes(".gemini\\bin"))).toHaveLength(1)
        expect(winDirs).toContain("C:\\Users\\Tester\\.gemini\\bin")
        expect(winDirs).toContain("C:\\Users\\Tester\\.gemini\\antigravity\\bin")
        expect(winDirs).toContain("C:\\Users\\Tester\\.gemini\\antigravity-cli\\bin")
        expect(winDirs).toContain("C:\\Users\\Tester\\.local\\bin")
        expect(winDirs).toContain("C:\\Users\\Tester\\AppData\\Local\\agy\\bin")
        expect(winDirs).toContain("C:\\Users\\Tester\\AppData\\Local\\Programs\\Antigravity\\bin")
        expect(winDirs).toContain("C:\\Users\\Tester\\AppData\\Local\\Programs\\Antigravity\\resources\\app\\bin")
        expect(winDirs).toContain("C:\\Program Files\\Antigravity\\bin")

        const macDirs = getAntigravityBinarySearchDirectories({
            platform: "darwin",
            homeDir: "/Users/tester",
            env: { PATH: "/custom/bin" },
        })
        expect(macDirs).toContain("/Users/tester/.gemini/bin")
        expect(macDirs).toContain("/Users/tester/.local/bin")
        expect(macDirs).toContain("/Applications/Antigravity.app/Contents/Resources/app/bin")
        expect(macDirs).toContain("/opt/homebrew/bin")

        const linuxDirs = getAntigravityBinarySearchDirectories({
            platform: "linux",
            homeDir: "/home/tester",
            env: { PATH: "" },
        })
        expect(linuxDirs).toContain("/home/tester/.gemini/bin")
        expect(linuxDirs).toContain("/home/tester/.local/bin")
        expect(linuxDirs).toContain("/opt/antigravity/bin")
        expect(linuxDirs).toContain("/usr/local/bin")
    })

    it("auto-discovers agy in ~/.gemini/bin and supports ~/, quotes, and directory overrides", async () => {
        const fakeHome = createTempDir("dline-agy-home-")
        const geminiBinDir = path.join(fakeHome, ".gemini", "bin")
        fs.mkdirSync(geminiBinDir, { recursive: true })

        const isWin = process.platform === "win32"
        const execName = isWin ? "agy.cmd" : "agy"
        const execPath = path.join(geminiBinDir, execName)
        if (isWin) {
            fs.writeFileSync(execPath, "@echo off\r\necho agy 1.6.1\r\n", "utf8")
        } else {
            fs.writeFileSync(execPath, "#!/bin/sh\necho 'agy 1.6.1'\n", "utf8")
            fs.chmodSync(execPath, 0o755)
        }

        // Empty PATH & unset DLINE_ANTIGRAVITY_BIN -> falls back to ~/.gemini/bin
        const earlyPathDir = createTempDir("dline-agy-early-path-")
        if (isWin) {
            // An extensionless POSIX `agy` wrapper in an earlier dir must be skipped on Windows.
            fs.writeFileSync(path.join(earlyPathDir, "agy"), "#!/bin/sh\necho posix\n", "utf8")
        }

        const autoResolved = resolveAntigravityBinary(undefined, {
            homeDir: fakeHome,
            env: isWin ? { PATH: earlyPathDir, LOCALAPPDATA: fakeHome, APPDATA: fakeHome } : { PATH: "" },
        })
        expect(autoResolved.found).toBe(true)
        expect(autoResolved.binaryPath).toBe(execPath)

        // Quoted custom directory override with ~/ or ~\ expansion resolves the executable cleanly
        expect(expandHomePath("~/custom/agy", fakeHome)).toBe(path.join(fakeHome, "custom/agy"))
        expect(expandHomePath("~\\.gemini\\bin", fakeHome)).toBe(geminiBinDir)
        expect(validateBinaryPath(`"${execPath}"`)).toEqual({ valid: true, normalized: execPath })

        const dirOverrideResolved = resolveAntigravityBinary(`"~${path.sep}.gemini${path.sep}bin"`, {
            homeDir: fakeHome,
            env: {},
        })
        expect(dirOverrideResolved.found).toBe(true)
        expect(dirOverrideResolved.binaryPath).toBe(execPath)

        const fileOverrideResolved = resolveAntigravityBinary(`"~/${".gemini/bin/" + execName}"`, {
            homeDir: fakeHome,
            env: {},
        })
        expect(fileOverrideResolved.found).toBe(true)
        expect(fileOverrideResolved.binaryPath).toBe(execPath)

        if (isWin) {
            // Ensure cmd/bat probing also works when binary directory contains spaces
            const spacedDir = createTempDir("dline agy spaced ")
            const spacedCmd = path.join(spacedDir, "agy.cmd")
            fs.writeFileSync(spacedCmd, "@echo off\r\necho agy 1.6.2\r\n", "utf8")
            const spacedProbe = await probeAntigravityBinary(spacedCmd)
            expect(spacedProbe.found).toBe(true)
            expect(spacedProbe.version).toBe("1.6.2")
            expect(spacedProbe.meetsMinVersion).toBe(true)
        }
    })

    it("extracts thought_level config options and applies enableThinking / effort changes", async () => {
        const configOptions = [
            {
                type: "select" as const,
                id: "thought_level",
                name: "Thinking Level",
                category: "thought_level" as const,
                currentValue: "medium",
                options: [
                    { value: "none", name: "Off" },
                    { value: "low", name: "Low" },
                    { value: "medium", name: "Medium" },
                    { value: "high", name: "High" },
                ],
            },
        ]

        const extracted = extractThoughtLevelFromConfigOptions(configOptions)
        expect(extracted.configId).toBe("thought_level")
        expect(extracted.currentValue).toBe("medium")
        expect(extracted.options.map((o) => o.value)).toEqual(["none", "low", "medium", "high"])

        // Fallback id match + grouped select options
        const groupedExtracted = extractThoughtLevelFromConfigOptions([
            {
                type: "select" as const,
                id: "effort",
                name: "Effort",
                currentValue: "low",
                options: [
                    {
                        group: "tiers",
                        name: "Tiers",
                        options: [
                            { value: "off", name: "Off" },
                            { value: "high", name: "High" },
                        ],
                    },
                ],
            },
        ])
        expect(groupedExtracted.configId).toBe("effort")
        expect(groupedExtracted.options.map((o) => o.value)).toEqual(["off", "high"])

        const setConfigOption = vi.fn(async (_sessionId: string, configId: string, value: string) => ({
            configOptions: [
                {
                    ...configOptions[0],
                    id: configId,
                    currentValue: value,
                },
            ],
        }))

        // Case-insensitive effort match
        const updatedHigh = await applyAcpThoughtLevel({ setConfigOption }, "sess-1", configOptions, {
            enableThinking: true,
            effort: "HIGH",
        })
        expect(setConfigOption).toHaveBeenCalledWith("sess-1", "thought_level", "high")
        expect(extractThoughtLevelFromConfigOptions(updatedHigh).currentValue).toBe("high")

        // Disable thinking maps to "none"
        setConfigOption.mockClear()
        const updatedOff = await applyAcpThoughtLevel({ setConfigOption }, "sess-1", configOptions, {
            enableThinking: false,
        })
        expect(setConfigOption).toHaveBeenCalledWith("sess-1", "thought_level", "none")
        expect(extractThoughtLevelFromConfigOptions(updatedOff).currentValue).toBe("none")

        // Matching currentValue is a no-op
        setConfigOption.mockClear()
        await applyAcpThoughtLevel({ setConfigOption }, "sess-1", configOptions, {
            enableThinking: true,
            effort: "medium",
        })
        expect(setConfigOption).not.toHaveBeenCalled()
    })

    it("provisions an idempotent isolated Mode A workspace without username and with a zero-tool dline-provider agent", () => {
        const tempRoot = createTempDir("dline-isolated-provider-")

        const first = ensureAntigravityProviderWorkspace(tempRoot)
        expect(path.basename(first.cwd)).toBe("dline-antigravity-provider")
        expect(first.agentName).toBe(ANTIGRAVITY_PROVIDER_AGENT_NAME)
        expect(fs.existsSync(first.agentFilePath)).toBe(true)
        const initialContent = fs.readFileSync(first.agentFilePath, "utf8")
        expect(initialContent).toContain("name: dline-provider")
        expect(initialContent).toContain("mainAgent: true")
        expect(initialContent).toContain("tools: []")

        // Repeated call is idempotent and restores tampered content
        fs.writeFileSync(first.agentFilePath, "corrupted", "utf8")
        const second = ensureAntigravityProviderWorkspace(tempRoot)
        expect(second.cwd).toBe(first.cwd)
        expect(second.agentFilePath).toBe(first.agentFilePath)
        expect(fs.readFileSync(second.agentFilePath, "utf8")).toBe(initialContent)

        const third = ensureAntigravityProviderWorkspace(tempRoot)
        expect(third).toEqual(second)
    })

    it("detects _meta.antigravity.systemPrompt.append capability safely", () => {
        expect(supportsAcpSystemPromptAppend(undefined)).toBe(false)
        expect(supportsAcpSystemPromptAppend({ protocolVersion: 1, agentCapabilities: {} } as never)).toBe(false)
        expect(
            supportsAcpSystemPromptAppend({
                protocolVersion: 1,
                agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
            } as never),
        ).toBe(true)
        expect(
            supportsAcpSystemPromptAppend({
                protocolVersion: 1,
                agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: false } } } },
            } as never),
        ).toBe(false)
    })

    it("evicts pooled ACP processes only under the targeted task directory", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"

        const tasksRoot = createTempDir("dline-pool-evict-")
        const taskACwd = path.join(tasksRoot, "task-a", "dline-antigravity-provider")
        const taskBCwd = path.join(tasksRoot, "task-b", "dline-antigravity-provider")
        fs.mkdirSync(taskACwd, { recursive: true })
        fs.mkdirSync(taskBCwd, { recursive: true })

        const pool = new AntigravityAcpProcessPool(60_000)
        try {
            const leaseA = await pool.acquire({ binaryPath: FAKE_SERVER_PATH, mode: "provider", cwd: taskACwd })
            const leaseB = await pool.acquire({ binaryPath: FAKE_SERVER_PATH, mode: "provider", cwd: taskBCwd })
            leaseA.release()
            leaseB.release()
            expect(pool.size()).toBe(2)

            await pool.evictByCwdPrefix(path.join(tasksRoot, "task-a"))

            expect(pool.size()).toBe(1)
            expect(leaseA.client.isAlive()).toBe(false)
            expect(leaseB.client.isAlive()).toBe(true)
        } finally {
            await pool.invalidateAll()
        }
    })

    it("extracts and normalizes ACP PromptResponse.usage across disjoint and inclusive servers", () => {
        expect(extractAcpPromptUsage(undefined)).toBeUndefined()
        expect(extractAcpPromptUsage({ stopReason: "end_turn" })).toBeUndefined()
        expect(extractAcpPromptUsage({ stopReason: "end_turn", usage: null })).toBeUndefined()
        expect(extractAcpPromptUsage({ stopReason: "end_turn", usage: [] })).toBeUndefined()
        expect(extractAcpPromptUsage({ stopReason: "end_turn", usage: { inputTokens: -5 } })).toBeUndefined()

        // Disjoint Gemini/Claude payload matching observed agy.exe ACP responses
        expect(
            extractAcpPromptUsage({
                stopReason: "end_turn",
                usage: {
                    inputTokens: 2163,
                    outputTokens: 24,
                    cachedReadTokens: 2004,
                    cachedWriteTokens: 0,
                    thoughtTokens: 21,
                    totalTokens: 4191,
                },
            }),
        ).toEqual({
            inputTokens: 2163,
            outputTokens: 24,
            cacheReadTokens: 2004,
            cacheWriteTokens: 0,
            thoughtsTokenCount: 21,
            totalTokens: 4191,
        })

        // Inclusive inputTokens (includes cached tokens) -> subtracts cachedTotal to stay disjoint
        expect(
            extractAcpPromptUsage({
                stopReason: "end_turn",
                usage: {
                    inputTokens: 6861,
                    outputTokens: 5,
                    cachedReadTokens: 6485,
                    cachedWriteTokens: 0,
                    thoughtTokens: 0,
                    totalTokens: 6866,
                },
            }),
        ).toEqual({
            inputTokens: 376,
            outputTokens: 5,
            cacheReadTokens: 6485,
            cacheWriteTokens: 0,
            thoughtsTokenCount: 0,
            totalTokens: 6866,
        })

        // Exclusive outputTokens (excludes thoughtTokens) -> folds thoughtTokens into inclusive outputTokens
        expect(
            extractAcpPromptUsage({
                stopReason: "end_turn",
                usage: {
                    inputTokens: 376,
                    outputTokens: 5,
                    cachedReadTokens: 6485,
                    cachedWriteTokens: 0,
                    thoughtTokens: 10,
                    totalTokens: 6876,
                },
            }),
        ).toEqual({
            inputTokens: 376,
            outputTokens: 15,
            cacheReadTokens: 6485,
            cacheWriteTokens: 0,
            thoughtsTokenCount: 10,
            totalTokens: 6876,
        })
    })

    it("extracts per-model effort levels from session availableModels and detects fixed models", () => {
        const discovered = [
            { id: "gemini-4-neon", name: "Gemini 4 Neon" },
            { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
            { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        ]
        const extracted = extractPerModelEffortLevels(
            {
                sessionId: "sess-1",
                models: {
                    currentModelId: "gemini-4-neon-high",
                    availableModels: [
                        { modelId: "gemini-4-neon-high", name: "High" },
                        { modelId: "gemini-4-neon-low", name: "Low" },
                        { modelId: "gemini-4-neon-xhigh", name: "XHigh" },
                        { modelId: "gemini-4-neon-medium", name: "Medium" },
                        { modelId: "claude-opus-5-5-medium", name: "Medium" },
                        { modelId: "claude-opus-5-5-low", name: "Low" },
                        { modelId: "claude-opus-5-5-high", name: "High" },
                        { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator" },
                    ],
                },
            } as never,
            discovered,
        )

        expect(extracted.get("gemini-4-neon")).toEqual(["low", "medium", "high", "xhigh"])
        expect(extracted.get("claude-opus-5-5")).toEqual(["low", "medium", "high"])
        expect(extracted.get("gemini-pro-orchestrator-neon")).toEqual([])

        expect(extractPerModelEffortLevels({ sessionId: "sess-2" } as never, discovered).size).toBe(0)
        expect(
            extractPerModelEffortLevels(
                {
                    sessionId: "sess-3",
                    models: {
                        currentModelId: "gemini-4-neon",
                        availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
                    },
                } as never,
                discovered,
            ).size,
        ).toBe(0)
    })
})

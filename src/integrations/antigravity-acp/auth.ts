import os from "node:os"
import type { AuthMethod, AuthMethodTerminal } from "@agentclientprotocol/sdk"
import { AntigravityAuthStatus } from "@shared/proto/dline/account"
import { probeAntigravityBinary } from "./binary"
import { invalidateAntigravityAcpProcesses } from "./process-pool"
import {
    AntigravityAcpClient,
    isAuthRequiredError,
    isKeyringLockedText,
    isMethodNotFoundError,
    sanitizeAcpText,
} from "./protocol-client"
import type { AntigravityAuthSnapshot, AntigravitySignInResult } from "./types"

export interface TerminalLaunchRequest {
    readonly name: string
    readonly shellPath: string
    readonly shellArgs: readonly string[]
    readonly env?: Readonly<Record<string, string>>
    readonly onDidClose?: () => void | Promise<void>
}

export interface AntigravityAuthHostAdapter {
    isRemoteSession(): Promise<boolean> | boolean
    openAuthTerminal(request: TerminalLaunchRequest): Promise<boolean>
}

function isTerminalAuthMethod(method: AuthMethod): method is AuthMethodTerminal & { type: "terminal" } {
    return (method as { type?: unknown }).type === "terminal"
}

const defaultHostAdapter: AntigravityAuthHostAdapter = {
    async isRemoteSession(): Promise<boolean> {
        if (process.env.SSH_CONNECTION || process.env.SSH_CLIENT) {
            return true
        }
        try {
            const vscode = await import("vscode")
            return Boolean(vscode.env?.remoteName)
        } catch {
            return false
        }
    },

    async openAuthTerminal(request: TerminalLaunchRequest): Promise<boolean> {
        try {
            const vscode = await import("vscode")
            if (!vscode.window?.createTerminal) {
                return false
            }
            const terminal = vscode.window.createTerminal({
                name: request.name,
                shellPath: request.shellPath,
                shellArgs: [...request.shellArgs],
                env: request.env ? { ...request.env } : undefined,
            })
            terminal.show(false)
            if (request.onDidClose && vscode.window.onDidCloseTerminal) {
                const disposable = vscode.window.onDidCloseTerminal((closedTerminal) => {
                    if (closedTerminal === terminal) {
                        disposable.dispose()
                        void request.onDidClose?.()
                    }
                })
            }
            return true
        } catch {
            return false
        }
    },
}

/**
 * Zero-token-custody authentication manager for Antigravity ACP.
 * Delegates credential storage and OAuth completely to the local `agy` binary.
 */
export class AntigravityAcpAuthManager {
    constructor(private readonly host: AntigravityAuthHostAdapter = defaultHostAdapter) {}

    async getAuthStatus(options?: { binaryPath?: string; cwd?: string }): Promise<AntigravityAuthSnapshot> {
        const probe = await probeAntigravityBinary(options?.binaryPath)
        if (!probe.found || !probe.binaryPath) {
            return {
                status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_CLI_MISSING,
                message: probe.error,
                authMethods: [],
                supportsAgentAuth: false,
                supportsTerminalAuth: false,
            }
        }
        if (!probe.meetsMinVersion) {
            return {
                status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_VERSION_TOO_OLD,
                cliVersion: probe.version,
                binaryPath: probe.binaryPath,
                message: probe.error,
                authMethods: [],
                supportsAgentAuth: false,
                supportsTerminalAuth: false,
            }
        }

        const cwd = options?.cwd || os.tmpdir()
        const client = new AntigravityAcpClient(probe.binaryPath, {
            binaryPath: probe.binaryPath,
            mode: "provider",
            cwd,
            includeDefaultCustomizations: false,
        })

        let authMethods: AuthMethod[] = []
        try {
            const init = await client.initialize({ enableTerminalAuth: true })
            authMethods = init.authMethods ?? []
            const supportsTerminalAuth = authMethods.some((method) => isTerminalAuthMethod(method))
            const supportsAgentAuth = authMethods.some((method) => !isTerminalAuthMethod(method))

            try {
                const session = await client.newSession({ cwd })
                await client.closeSession(session.sessionId)
                return {
                    status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN,
                    cliVersion: probe.version,
                    binaryPath: probe.binaryPath,
                    authMethods,
                    supportsAgentAuth,
                    supportsTerminalAuth,
                }
            } catch (error) {
                const combinedDiagnostics = `${error instanceof Error ? error.message : String(error)}\n${client.getSanitizedStderr()}`
                if (isKeyringLockedText(combinedDiagnostics)) {
                    return {
                        status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_KEYRING_LOCKED,
                        cliVersion: probe.version,
                        binaryPath: probe.binaryPath,
                        message:
                            "OS keyring/Secret Service is locked or unavailable. Unlock your desktop keyring or sign in via terminal.",
                        authMethods,
                        supportsAgentAuth,
                        supportsTerminalAuth,
                    }
                }
                if (isAuthRequiredError(error)) {
                    return {
                        status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_OUT,
                        cliVersion: probe.version,
                        binaryPath: probe.binaryPath,
                        message: "Antigravity CLI is installed but not signed in.",
                        authMethods,
                        supportsAgentAuth,
                        supportsTerminalAuth,
                    }
                }
                return {
                    status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_ERROR,
                    cliVersion: probe.version,
                    binaryPath: probe.binaryPath,
                    message: sanitizeAcpText(error instanceof Error ? error.message : String(error)),
                    authMethods,
                    supportsAgentAuth,
                    supportsTerminalAuth,
                }
            }
        } catch (error) {
            const combinedDiagnostics = `${error instanceof Error ? error.message : String(error)}\n${client.getSanitizedStderr()}`
            return {
                status: isKeyringLockedText(combinedDiagnostics)
                    ? AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_KEYRING_LOCKED
                    : AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_ERROR,
                cliVersion: probe.version,
                binaryPath: probe.binaryPath,
                message: sanitizeAcpText(error instanceof Error ? error.message : String(error)),
                authMethods,
                supportsAgentAuth: false,
                supportsTerminalAuth: false,
            }
        } finally {
            await client.dispose()
        }
    }

    async startSignIn(options?: {
        binaryPath?: string
        cwd?: string
        onAuthChanged?: () => void | Promise<void>
    }): Promise<AntigravitySignInResult> {
        const snapshot = await this.getAuthStatus({ binaryPath: options?.binaryPath, cwd: options?.cwd })
        if (snapshot.status === AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN) {
            await options?.onAuthChanged?.()
            return {
                status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN,
                openedTerminal: false,
                message: "Already signed in to Antigravity.",
            }
        }
        if (
            snapshot.status === AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_CLI_MISSING ||
            snapshot.status === AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_VERSION_TOO_OLD ||
            !snapshot.binaryPath
        ) {
            return {
                status: snapshot.status,
                openedTerminal: false,
                message: snapshot.message,
            }
        }

        const isRemote = await this.host.isRemoteSession()
        const agentMethod = snapshot.authMethods.find((method) => !isTerminalAuthMethod(method))
        const terminalMethod = snapshot.authMethods.find((method) => isTerminalAuthMethod(method))

        if (!isRemote && agentMethod) {
            const cwd = options?.cwd || os.tmpdir()
            const client = new AntigravityAcpClient(snapshot.binaryPath, {
                binaryPath: snapshot.binaryPath,
                mode: "provider",
                cwd,
                includeDefaultCustomizations: false,
            })
            try {
                await client.initialize({ enableTerminalAuth: true })
                await client.authenticate(agentMethod.id)
                await invalidateAntigravityAcpProcesses()
                await options?.onAuthChanged?.()
                return {
                    status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN,
                    openedTerminal: false,
                    message: "Signed in to Antigravity.",
                }
            } catch (error) {
                if (!terminalMethod && !isMethodNotFoundError(error)) {
                    return {
                        status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_ERROR,
                        openedTerminal: false,
                        message: sanitizeAcpText(error instanceof Error ? error.message : String(error)),
                    }
                }
            } finally {
                await client.dispose()
            }
        }

        const shellArgs = ["acp", ...(terminalMethod?.args?.length ? terminalMethod.args : ["--login"])]
        const opened = await this.host.openAuthTerminal({
            name: "Antigravity Sign-In",
            shellPath: snapshot.binaryPath,
            shellArgs,
            env: terminalMethod?.env,
            onDidClose: async () => {
                await invalidateAntigravityAcpProcesses()
                await options?.onAuthChanged?.()
            },
        })

        if (!opened) {
            return {
                status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_OUT,
                openedTerminal: false,
                message: `Run "${snapshot.binaryPath} ${shellArgs.join(" ")}" in a terminal to complete Google sign-in.`,
            }
        }

        return {
            status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_OUT,
            openedTerminal: true,
            message: "Complete Google sign-in in the Antigravity terminal, then close it or click Refresh Status.",
        }
    }

    async signOut(options?: { binaryPath?: string; cwd?: string }): Promise<AntigravityAuthSnapshot> {
        await invalidateAntigravityAcpProcesses()
        const probe = await probeAntigravityBinary(options?.binaryPath)
        if (!probe.found || !probe.binaryPath || !probe.meetsMinVersion) {
            return await this.getAuthStatus(options)
        }

        const cwd = options?.cwd || os.tmpdir()
        const client = new AntigravityAcpClient(probe.binaryPath, {
            binaryPath: probe.binaryPath,
            mode: "provider",
            cwd,
            includeDefaultCustomizations: false,
        })
        let logoutUnsupported = false
        try {
            await client.initialize({ enableTerminalAuth: true })
            await client.logout()
        } catch (error) {
            if (isMethodNotFoundError(error)) {
                logoutUnsupported = true
            }
        } finally {
            await client.dispose()
        }

        await invalidateAntigravityAcpProcesses()
        const nextStatus = await this.getAuthStatus(options)
        if (logoutUnsupported && nextStatus.status === AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN) {
            return {
                ...nextStatus,
                message: "This Antigravity CLI version does not expose ACP logout; sign out directly from the `agy` CLI.",
            }
        }
        return nextStatus
    }
}

export const antigravityAcpAuthManager = new AntigravityAcpAuthManager()

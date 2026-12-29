import type { AuthMethod, RequestPermissionRequest, RequestPermissionResponse, SessionUpdate } from "@agentclientprotocol/sdk"
import type { IgnoreController } from "@core/ignore/IgnoreController"
import type { CommandPermissionController } from "@core/permissions"
import type { ConfigurableCeilings } from "@core/task/kernel/turn/approval-kind"
import type { AutoApprovalSettings } from "@shared/AutoApprovalSettings"
import type { AntigravityAuthStatus } from "@shared/proto/dline/account"

export type AntigravityAcpMode = "provider" | "delegated_subagent"

export interface AntigravityBinaryProbeResult {
    readonly found: boolean
    readonly binaryPath?: string
    readonly version?: string
    readonly meetsMinVersion: boolean
    readonly error?: string
}

export interface AntigravityAcpLaunchConfig {
    readonly binaryPath?: string
    readonly mode: AntigravityAcpMode
    readonly cwd: string
    /** Owning VS Code workspace root used to scope persisted PID cleanup. */
    readonly workspacePath?: string
    readonly additionalDirectories?: readonly string[]
    readonly agentName?: string
    readonly enableSandbox?: boolean
    readonly disableTelemetry?: boolean
    readonly includeDefaultCustomizations?: boolean
    /** Effective Dline window for provider processes. Other ACP clients inherit the CLI default. */
    readonly autoCompactTokens?: number
    readonly env?: Readonly<Record<string, string>>
}

export interface AntigravityDiscoveredModel {
    readonly id: string
    readonly name: string
    readonly description?: string
    readonly group?: string
}

export interface AntigravityModelCatalogExtraction {
    readonly configId?: string
    readonly currentValue?: string
    readonly models: readonly AntigravityDiscoveredModel[]
}

export interface AntigravityThoughtLevelOption {
    readonly value: string
    readonly name: string
    readonly description?: string
}

export interface AntigravityThoughtLevelExtraction {
    readonly configId?: string
    readonly currentValue?: string
    readonly options: readonly AntigravityThoughtLevelOption[]
}

export interface AntigravityAuthSnapshot {
    readonly status: AntigravityAuthStatus
    readonly cliVersion?: string
    readonly binaryPath?: string
    readonly message?: string
    readonly authMethods: readonly AuthMethod[]
    readonly supportsAgentAuth: boolean
    readonly supportsTerminalAuth: boolean
}

export interface AntigravitySignInResult {
    readonly status: AntigravityAuthStatus
    readonly openedTerminal: boolean
    readonly message?: string
}

export interface AntigravitySessionHandlers {
    readonly onUpdate?: (update: SessionUpdate) => void
    readonly onPermission?: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>
}

/** Normalized per-prompt token and prompt-cache usage parsed from ACP `PromptResponse.usage`. */
export interface AntigravityPromptUsage {
    /** Non-cache input tokens (disjoint from `cacheReadTokens` and `cacheWriteTokens`). */
    readonly inputTokens: number
    /** Inclusive billed output tokens (including `thoughtsTokenCount`). */
    readonly outputTokens: number
    readonly cacheReadTokens?: number
    readonly cacheWriteTokens?: number
    readonly thoughtsTokenCount?: number
    readonly totalTokens?: number
}

export interface AntigravityPermissionPolicyContext {
    readonly autoApprovalSettings: AutoApprovalSettings
    readonly ceilings?: ConfigurableCeilings
    readonly yoloMode?: boolean
    readonly approveAll?: boolean
    readonly cwd: string
    readonly additionalDirectories?: readonly string[]
    readonly ignoreController?: Pick<IgnoreController, "validateAccess" | "validateCommand">
    readonly commandPermissionController?: Pick<CommandPermissionController, "validateCommand">
    /** Only true for a single foreground subagent run where explicit modal/row confirmation is safe. */
    readonly allowExplicitApproval: boolean | (() => boolean)
    readonly promptUser?: (summary: string, request: RequestPermissionRequest) => Promise<boolean>
}

export interface AntigravityPermissionEvaluation {
    readonly decision: "auto_allow" | "prompt" | "reject"
    readonly reason: string
    readonly summary: string
    readonly targetPaths: readonly string[]
    readonly command?: string
}

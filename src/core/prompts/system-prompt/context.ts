import type { CapabilityToggleState } from "@core/prompts/capabilities/CapabilitiesAggregator"
import type { CapabilitiesSnapshot } from "@core/prompts/capabilities/types"
import type { PromptProfile } from "@core/prompts/profiles/types"
import type { McpServer } from "@shared/mcp"
import type { ApiFormat } from "@shared/proto/dline/models/metadata"
import type { ApiProviderInfo } from "@/core/api"
import type { WebSearchRoutingPlan } from "@/core/api/server-tools"
import type { LocalWebToolCapabilities } from "@/services/web-tools/LocalWebToolCapabilities"
import type { BrowserSettings } from "@/shared/BrowserSettings"
import type { FocusChainSettings } from "@/shared/FocusChainSettings"
import type { SkillMetadata } from "@/shared/skills"
import type { TaskCapabilityToggles } from "@/shared/TaskCapabilityToggles"
import type { DlineDefaultTool } from "@/shared/tools"

/** Complete runtime context consumed by profile prompt generators. */
export interface SystemPromptContext {
    readonly taskId?: string
    readonly promptProfile: PromptProfile
    readonly providerInfo: ApiProviderInfo
    readonly cwd?: string
    readonly ide: string
    readonly supportsBrowserUse?: boolean
    /** Prompt-visible MCP projection. Execution still uses the real McpHub. */
    readonly mcpHub?: { getServers(): McpServer[] }
    readonly skills?: SkillMetadata[]
    readonly capabilities?: CapabilitiesSnapshot
    readonly capabilitiesSection?: string
    readonly capabilityToggleState?: CapabilityToggleState
    /** Complete Task-scoped execution snapshot frozen alongside prompt and tools. */
    readonly taskCapabilityToggles?: TaskCapabilityToggles
    readonly focusChainSettings?: FocusChainSettings
    readonly globalClineRulesFileInstructions?: string
    readonly localClineRulesFileInstructions?: string
    readonly localCursorRulesFileInstructions?: string
    readonly localCursorRulesDirInstructions?: string
    readonly localWindsurfRulesFileInstructions?: string
    readonly localAgentsRulesFileInstructions?: string
    readonly clineIgnoreInstructions?: string
    readonly preferredLanguageInstructions?: string
    readonly browserSettings?: BrowserSettings
    readonly isTesting?: boolean
    readonly runtimePlaceholders?: Readonly<Record<string, unknown>>
    readonly yoloModeToggled?: boolean
    readonly subagentsEnabled?: boolean
    readonly clineWebToolsEnabled?: boolean
    readonly webSearchRoutingPlan?: WebSearchRoutingPlan
    readonly localWebToolCapabilities?: LocalWebToolCapabilities
    readonly imageGenerationAvailable?: boolean
    /** Image model ID of the currently bound image profile, used to select model-specific tool guidance. */
    readonly imageModelId?: string
    readonly isMultiRootEnabled?: boolean
    readonly workspaceRoots?: Array<{ path: string; name: string; vcs?: string }>
    readonly isSubagentsEnabledAndCliInstalled?: boolean
    readonly isCliSubagent?: boolean
    readonly isSubagentRun?: boolean
    readonly isCliEnvironment?: boolean
    readonly enableNativeToolCalls?: boolean
    /**
     * Wire protocol the current request will be sent with.
     *
     * Tool schemas are validated by the transport, not by the vendor: an
     * Anthropic Messages endpoint rejects the OpenAI function wrapper no matter
     * which provider is configured. When this is absent, projection falls back to
     * the provider identity so every existing provider keeps its current shape.
     */
    readonly selectedApiFormat?: ApiFormat
    /**
     * MCP tools are reached through the capability catalog, load_mcp, and use_mcp_tool
     * instead of travelling as native tool definitions. Only `true` withholds them.
     */
    readonly mcpToolsOnDemand?: boolean
    /** A prompt variant may require serial guidance. Ordinary requests allow independent calls. */
    readonly enableParallelToolCalling?: boolean
    readonly terminalExecutionMode?: "vscodeTerminal" | "backgroundExec"
    readonly defaultTerminalProfile?: string
    readonly terminalCommandTimeoutSeconds?: number
    readonly disableTools?: readonly DlineDefaultTool[]
}

export function allowsParallelTools(context: SystemPromptContext): boolean {
    return context.enableParallelToolCalling !== false
}

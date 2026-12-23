import { buildApiHandler, buildApiHandlerFromProfile } from "@core/api"
import { applyTaskRuntimeOverrides } from "@core/api/runtime-profile"
import { resolveProfileReasoningConfig } from "@shared/task-reasoning"
import { DlineDefaultTool } from "@shared/tools"
import type { TaskConfig } from "../types/TaskConfig"
import type { AgentBaseConfig } from "./AgentConfigLoader"
import { DEFAULT_SUBAGENT_ALLOWED_TOOLS, isDefaultSubagentName } from "./DefaultSubagentConfig"
import { selectSubagentProfile } from "./SubagentProfile"
import { sanitizeSubagentTools } from "./subagent-tool-policy"

export type AgentConfig = Partial<AgentBaseConfig>
export type SubagentCapabilityConfig = Pick<AgentConfig, "rules" | "skills" | "workflows" | "mcp">

export const SUBAGENT_DEFAULT_ALLOWED_TOOLS = DEFAULT_SUBAGENT_ALLOWED_TOOLS

export const SUBAGENT_COMPLETION_CONTRACT = `# Required Completion Protocol
A subagent run can finish and return to its parent only by calling the attempt_completion tool with a non-empty result field.
Plain assistant text cannot complete a subagent run, even when it contains final findings, an error, or a blocker.
When the work is complete or cannot proceed, call attempt_completion and put the full findings or blocker in result.`

export const SUBAGENT_SYSTEM_SUFFIX = `# Subagent Execution Mode
You are running as a research subagent. Your job is to explore the codebase and gather information to answer the question.
Explore, read related files, trace through call chains, and build a complete picture before reporting back.
Use only the tools exposed for this subagent profile.
Unless the subagent prompt explicitly asks for detailed analysis, keep the result concise and focus on the files the main agent should read next.
Include a section titled "Relevant file paths" and list only file paths, one per line.
Do not include line numbers, summaries, or per-file explanations unless explicitly requested.

${SUBAGENT_COMPLETION_CONTRACT}`

export class SubagentBuilder {
    private readonly agentConfig: AgentConfig = {}
    private readonly allowedTools: DlineDefaultTool[]
    private readonly apiHandler: ReturnType<typeof buildApiHandler>
    private readonly profileId: string | undefined
    private readonly profileName: string | undefined
    private readonly reasoningConfig: ReturnType<typeof resolveProfileReasoningConfig>

    constructor(
        baseConfig: TaskConfig,
        subagentName?: string,
        agentConfig?: AgentBaseConfig,
        selection = selectSubagentProfile(baseConfig, agentConfig),
    ) {
        this.agentConfig = agentConfig ?? {}
        this.allowedTools = this.resolveAllowedTools(
            this.agentConfig.tools,
            !subagentName || isDefaultSubagentName(subagentName),
            this.agentConfig.toolsExplicitlyNarrowed === true,
        )

        if ("error" in selection) throw new Error(selection.error)
        const { configuration, profile } = selection
        this.profileName = configuration.actModeProfile
        this.profileId = configuration.actModeProfileId
        const runtimeProfile = profile ? applyTaskRuntimeOverrides(profile, configuration, "act") : undefined
        this.reasoningConfig = resolveProfileReasoningConfig(runtimeProfile)
        this.apiHandler = profile
            ? buildApiHandlerFromProfile(configuration, "act", profile)
            : buildApiHandler(configuration, "act")
    }

    getApiHandler(): ReturnType<typeof buildApiHandler> {
        return this.apiHandler
    }

    getAllowedTools(): DlineDefaultTool[] {
        return this.allowedTools
    }

    getConfiguredSkills(): string[] | undefined {
        return this.agentConfig.skills
    }

    /** Capability intent is separate from the Profile and Tools bound to this runner. */
    getCapabilityConfig(): SubagentCapabilityConfig {
        const { rules, skills, workflows, mcp } = this.agentConfig
        return { rules, skills, workflows, mcp }
    }

    getConfiguredMaxOutputTokens(): number | undefined {
        return this.agentConfig.maxOutputTokens
    }

    getProfileId(): string | undefined {
        return this.profileId
    }

    getProfileName(): string | undefined {
        return this.profileName
    }

    getReasoningConfig(): ReturnType<typeof resolveProfileReasoningConfig> {
        return this.reasoningConfig
    }

    buildSystemPrompt(generatedSystemPrompt: string): string {
        const configuredSystemPrompt = this.agentConfig.systemPrompt?.trim()
        const sections = [
            generatedSystemPrompt.trim(),
            configuredSystemPrompt ? `# Subagent Custom Instructions\n${configuredSystemPrompt}` : "",
            this.buildAgentIdentitySystemPrefix(),
            SUBAGENT_SYSTEM_SUFFIX,
        ]
        return sections.filter(Boolean).join("\n\n")
    }

    private resolveAllowedTools(
        configuredTools: DlineDefaultTool[] | undefined,
        builtInDefault: boolean,
        explicitlyNarrowed: boolean,
    ): DlineDefaultTool[] {
        return sanitizeSubagentTools(configuredTools, { builtInDefault, explicitlyNarrowed })
    }

    /**
     * Build an identity section for configured subagents.
     * @returns Agent identity prompt section or empty text.
     */
    private buildAgentIdentitySystemPrefix(): string {
        const name = this.agentConfig?.name?.trim()
        const description = this.agentConfig?.description?.trim()
        if (!name && !description) {
            return ""
        }

        const lines = ["# Agent Profile"]
        if (name) {
            lines.push(`Name: ${name}`)
        }
        if (description) {
            lines.push(`Description: ${description}`)
        }

        return lines.join("\n")
    }
}

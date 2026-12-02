import { AntigravityExecutionMode } from "@shared/proto/dline/provider/antigravity"
import type { TaskConfig } from "../types/TaskConfig"
import type { AgentBaseConfig } from "./AgentConfigLoader"
import { AntigravityAcpSubagentRunner, type AntigravitySubagentRunnerOptions } from "./AntigravityAcpSubagentRunner"
import { resolveSubagentProfileSelection } from "./SubagentBuilder"
import type { SubagentRunnerLike } from "./SubagentExecutor"
import { SubagentRunner } from "./SubagentRunner"

export type CreateSubagentRunnerOptions = AntigravitySubagentRunnerOptions

/**
 * Shared subagent factory routing Mode B `antigravity` Profiles to `AntigravityAcpSubagentRunner`
 * and all other Profiles (including Mode A `antigravity`) to Dline's standard XML/tool `SubagentRunner`.
 */
export function createSubagentRunner(
    baseConfig: TaskConfig,
    subagentName = "subagent",
    agentConfig?: AgentBaseConfig,
    options: CreateSubagentRunnerOptions = {},
): SubagentRunnerLike {
    const selection = resolveSubagentProfileSelection(baseConfig, agentConfig)
    const profile = selection.profile
    if (
        profile?.provider === "antigravity" &&
        profile.antigravity?.executionMode === AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT
    ) {
        return new AntigravityAcpSubagentRunner(baseConfig, profile, subagentName, agentConfig, options)
    }
    return new SubagentRunner(baseConfig, subagentName, agentConfig, options)
}

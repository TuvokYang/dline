import { applyTaskRuntimeOverrides } from "@core/api/runtime-profile"
import { AntigravityExecutionMode } from "@shared/proto/dline/provider/antigravity"
import type { TaskConfig } from "../types/TaskConfig"
import type { AgentBaseConfig } from "./AgentConfigLoader"
import { AntigravityAcpSubagentRunner, type AntigravitySubagentRunnerOptions } from "./AntigravityAcpSubagentRunner"
import type { SubagentRunnerLike } from "./SubagentExecutor"
import { selectSubagentProfile } from "./SubagentProfile"
import { SubagentRunner } from "./SubagentRunner"

export interface CreateSubagentRunnerOptions extends AntigravitySubagentRunnerOptions {
    readonly profileId?: string
}

/** Only explicit bindings are pinned. A default retry still follows Act. */
export interface BoundSubagentRunner {
    readonly runner: SubagentRunnerLike
    /** The activity's current attempt may be cancelled before the runner starts. */
    admissionSignal?: AbortSignal
    readonly profileId?: string
    readonly profileName?: string
}

/**
 * Shared subagent factory routing Mode B `antigravity` Profiles to `AntigravityAcpSubagentRunner`
 * and all other Profiles (including Mode A `antigravity`) to Dline's standard XML/tool `SubagentRunner`.
 */
export function createSubagentRunner(
    baseConfig: TaskConfig,
    subagentName = "subagent",
    agentConfig?: AgentBaseConfig,
    options: CreateSubagentRunnerOptions = {},
): BoundSubagentRunner | { error: string } {
    const selection = selectSubagentProfile(baseConfig, agentConfig, options.profileId)
    if ("error" in selection) return selection
    const { profile, configuration } = selection
    const profileName = agentConfig?.profile ?? options.profileId
    const runner =
        profile?.provider === "antigravity" &&
        profile.antigravity?.executionMode === AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT
            ? new AntigravityAcpSubagentRunner(
                  baseConfig,
                  applyTaskRuntimeOverrides(profile, configuration, "act"),
                  subagentName,
                  agentConfig,
                  options,
              )
            : new SubagentRunner(baseConfig, subagentName, agentConfig, options, selection)
    return { runner, profileName, profileId: profileName ? profile?.id : undefined }
}

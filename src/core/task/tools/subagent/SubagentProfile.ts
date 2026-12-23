import { readApiProfiles } from "@core/controller/file/getApiProfiles"
import { resolveProfileReference } from "@core/profiles/profile-binding"
import { formatResponse } from "@core/prompts/responses"
import type { ApiConfiguration } from "@shared/api"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { DlineDefaultTool } from "@shared/tools"
import type { TaskConfig } from "../types/TaskConfig"
import type { AgentBaseConfig } from "./AgentConfigLoader"

export interface SubagentSelection {
    readonly profile: ApiProfile | undefined
    readonly configuration: ApiConfiguration
}

/** An invalid binding is a refusal, not an instruction to inherit. */
export function checkSubagentProfile(
    agent?: Partial<AgentBaseConfig>,
    expectedId?: string,
): { profile: ApiProfile | undefined } | { error: string } {
    const reference = agent?.profile?.trim() || expectedId
    if (!reference) {
        return agent?.tools?.includes(DlineDefaultTool.GENERATE_IMAGE)
            ? { error: formatResponse.subagentImageProfileRequired() }
            : { profile: undefined }
    }
    const result = resolveProfileReference(readApiProfiles(), reference)
    if (
        result.status !== "resolved" ||
        (expectedId !== undefined && result.profile.id !== expectedId) ||
        !result.profile.enabled ||
        !result.profile.usedFor.includes("subagents")
    ) {
        return { error: formatResponse.subagentProfileUnavailable(reference) }
    }
    return { profile: result.profile }
}

/** Resolve once for both runner routing and handler creation. Only the default reads the parent Task. */
export function selectSubagentProfile(
    task: TaskConfig,
    agent?: Partial<AgentBaseConfig>,
    expectedId?: string,
): SubagentSelection | { error: string } {
    const { stateManager } = task.services
    const binding = checkSubagentProfile(agent, expectedId)
    if ("error" in binding) return binding
    if (binding.profile) {
        const { profile } = binding
        return {
            profile,
            configuration: {
                ...stateManager.getRequestDefaults(),
                actModeProfileId: profile.id,
                actModeProfile: profile.name,
                ulid: task.ulid,
            },
        }
    }

    const { configuration } = stateManager.resolveApiConfiguration(task.taskId)
    const parent = resolveProfileReference(readApiProfiles(), configuration.actModeProfileId ?? configuration.actModeProfile)
    const profile = parent.status === "resolved" && parent.profile.enabled ? parent.profile : undefined
    return {
        profile,
        configuration: {
            ...configuration,
            actModeProfileId: profile?.id ?? configuration.actModeProfileId,
            actModeProfile: profile?.name ?? configuration.actModeProfile,
            ulid: task.ulid,
        },
    }
}

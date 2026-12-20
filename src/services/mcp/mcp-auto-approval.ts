export interface McpToolApprovalConfig {
    autoApprove?: string[]
    disabledAutoApprove?: string[]
}

export interface McpToolApprovalDecision {
    forceApprove: boolean
    globalEnabled: boolean
    toolEnabled: boolean
}

/** Resolve the final MCP approval decision from override, category, and tool gates. */
export function isMcpToolAutoApproved(decision: McpToolApprovalDecision): boolean {
    return decision.forceApprove || (decision.globalEnabled && decision.toolEnabled)
}

/** Project persisted MCP approval settings into one tool's Configure state. */
export function resolveMcpToolAutoApprove(config: McpToolApprovalConfig, toolName: string): boolean {
    if (config.disabledAutoApprove) {
        return !config.disabledAutoApprove.includes(toolName)
    }
    if (config.autoApprove) {
        return config.autoApprove.includes(toolName)
    }
    // Without an explicit user grant every tool stays denied until the user opts in.
    return false
}

/** Update per-tool approval state while migrating legacy allowlists to the deny-list model. */
export function updateMcpToolAutoApproveConfig(
    config: McpToolApprovalConfig,
    toolNames: readonly string[],
    shouldAllow: boolean,
    availableToolNames: readonly string[],
): McpToolApprovalConfig {
    if (config.disabledAutoApprove) {
        const disabled = new Set(config.disabledAutoApprove)
        applyToolToggles(disabled, toolNames, shouldAllow)
        return { disabledAutoApprove: [...disabled].sort() }
    }

    // Without a complete live tool list a deny-list cannot express "only these tools".
    // Keep an explicit allowlist instead of writing an empty deny-list that would allow every future tool.
    if (availableToolNames.length === 0) {
        const allowed = new Set(config.autoApprove ?? [])
        applyAllowlistToggles(allowed, toolNames, shouldAllow)
        return { autoApprove: [...allowed].sort() }
    }

    // Default deny: an unconfigured server starts with every available tool disabled.
    const disabled = new Set(
        config.autoApprove
            ? availableToolNames.filter((toolName) => !config.autoApprove?.includes(toolName))
            : availableToolNames,
    )
    applyToolToggles(disabled, toolNames, shouldAllow)
    return { disabledAutoApprove: [...disabled].sort() }
}

function applyToolToggles(disabled: Set<string>, toolNames: readonly string[], shouldAllow: boolean): void {
    for (const toolName of toolNames) {
        if (shouldAllow) {
            disabled.delete(toolName)
        } else {
            disabled.add(toolName)
        }
    }
}

function applyAllowlistToggles(allowed: Set<string>, toolNames: readonly string[], shouldAllow: boolean): void {
    for (const toolName of toolNames) {
        if (shouldAllow) {
            allowed.add(toolName)
        } else {
            allowed.delete(toolName)
        }
    }
}

import { refreshClineRulesToggles } from "@core/context/instructions/user-instructions/agent-rules"
import { refreshExternalRulesToggles } from "@core/context/instructions/user-instructions/external-rules"
import { refreshWorkflowToggles } from "@core/context/instructions/user-instructions/workflows"
import { EmptyRequest } from "@shared/proto/dline/common"
import { RefreshedDlineToggles } from "@shared/proto/dline/file"
import { recordPerfPhase } from "@/services/telemetry/instrumentation/duration-recorder"
import { PerfDomain } from "@/services/telemetry/instrumentation/perf-domains"
import { Logger } from "@/shared/services/Logger"
import { getCwd, getDesktopDir } from "@/utils/path"
import type { Controller } from "../index"
import { rememberDiscoveredToggles } from "./capability-discovery-cache"
import { coalesceCapabilityScan } from "./refresh-coalescing"
import { refreshSkills } from "./refreshSkills"

/** Explicit refresh RPC retained for existing callers. */
export function refreshRules(controller: Controller, _request: EmptyRequest): Promise<RefreshedDlineToggles> {
    return coalesceCapabilityScan(controller, "rules", () => scanRules(controller))
}

export async function prepareRules(controller: Controller, cwd: string) {
    const [rulesRefresh, externalRefresh] = await Promise.all([
        refreshClineRulesToggles(controller, cwd),
        refreshExternalRulesToggles(controller, cwd),
    ])
    rememberDiscoveredToggles(
        controller,
        "rules",
        rulesRefresh.discoveredGlobalToggles,
        rulesRefresh.globalScanComplete,
        "global",
    )
    rememberDiscoveredToggles(controller, "rules", rulesRefresh.discoveredLocalToggles, rulesRefresh.localScanComplete)
    for (const kind of ["cursorRules", "windsurfRules", "agentsRules"] as const) {
        const scan = externalRefresh.discovered[kind]
        rememberDiscoveredToggles(controller, kind, scan.toggles, scan.complete)
    }
    return { rulesRefresh, externalRefresh }
}

async function scanRules(controller: Controller): Promise<RefreshedDlineToggles> {
    const startedAt = performance.now()
    try {
        const cwd = await getCwd(getDesktopDir())
        const [{ rulesRefresh, externalRefresh }, workflowsRefresh, { globalSkills, localSkills }] = await Promise.all([
            prepareRules(controller, cwd),
            refreshWorkflowToggles(controller, cwd),
            refreshSkills(controller),
        ])
        const { globalToggles, localToggles } = rulesRefresh
        const { cursorLocalToggles, windsurfLocalToggles, agentsLocalToggles } = externalRefresh
        const { globalWorkflowToggles, localWorkflowToggles } = workflowsRefresh
        rememberDiscoveredToggles(
            controller,
            "workflows",
            workflowsRefresh.discoveredGlobalToggles,
            workflowsRefresh.globalScanComplete,
            "global",
        )
        rememberDiscoveredToggles(
            controller,
            "workflows",
            workflowsRefresh.discoveredLocalToggles,
            workflowsRefresh.localScanComplete,
        )
        recordPerfPhase(
            PerfDomain.Capability,
            "rules_refresh_rpc",
            performance.now() - startedAt,
            {
                dlineRules: Object.keys(globalToggles).length + Object.keys(localToggles).length,
                externalRules:
                    Object.keys(cursorLocalToggles).length +
                    Object.keys(windsurfLocalToggles).length +
                    Object.keys(agentsLocalToggles).length,
                workflows: Object.keys(localWorkflowToggles).length + Object.keys(globalWorkflowToggles).length,
                skills: globalSkills.length + localSkills.length,
            },
            { taskId: controller.task?.taskId },
        )

        return RefreshedDlineToggles.create({
            globalClineRulesToggles: { toggles: globalToggles },
            localClineRulesToggles: { toggles: localToggles },
            localCursorRulesToggles: { toggles: cursorLocalToggles },
            localWindsurfRulesToggles: { toggles: windsurfLocalToggles },
            localAgentsRulesToggles: { toggles: agentsLocalToggles },
            localWorkflowToggles: { toggles: localWorkflowToggles },
            globalWorkflowToggles: { toggles: globalWorkflowToggles },
            localSkillsToggles: { toggles: buildSkillToggles(localSkills) },
            globalSkillsToggles: { toggles: buildSkillToggles(globalSkills) },
        })
    } catch (error) {
        Logger.error("Failed to refresh rules:", error)
        recordPerfPhase(PerfDomain.Capability, "rules_refresh_rpc_error", performance.now() - startedAt, undefined, {
            taskId: controller.task?.taskId,
        })
        if (Logger.isDebugEnabled()) {
            Logger.debug(
                `[CapabilityPerf] phase=rules_refresh_rpc_error taskId=${controller.task?.taskId ?? "none"} totalMs=${Math.round(performance.now() - startedAt)}`,
            )
        }
        throw error
    }
}

/**
 * Build a ClineRulesToggles map from SkillInfo array.
 * Maps skill name → enabled state (name from frontmatter, not file path).
 */
function buildSkillToggles(skills: { name: string; path: string; enabled: boolean }[]): Record<string, boolean> {
    const toggles: Record<string, boolean> = {}
    for (const skill of skills) {
        if (!skill.path.startsWith("remote:")) toggles[skill.path] = skill.enabled
    }
    return toggles
}

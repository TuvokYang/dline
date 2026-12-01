import {
    combineRuleToggles,
    getRuleFilesTotalContent,
    listRuleDirectory,
    scanRuleToggles,
} from "@core/context/instructions/user-instructions/rule-helpers"
import { formatResponse } from "@core/prompts/responses"
import { GlobalFileNames } from "@core/storage/disk"
import { resolveCapabilityToggles } from "@core/storage/settings/capability-toggle-store"
import { ClineRulesToggles } from "@shared/cline-rules"
import { fileExistsAtPath, isDirectory } from "@utils/fs"
import path from "path"
import { Controller } from "@/core/controller"
import { recordPerfPhase } from "@/services/telemetry/instrumentation/duration-recorder"
import { PerfDomain } from "@/services/telemetry/instrumentation/perf-domains"
import { Logger } from "@/shared/services/Logger"
import { getRuleSourceCache } from "./RuleSourceCache"

/** One editor-rule family's raw scan: what exists, and whether the scan is trustworthy. */
export interface ExternalRuleDiscovery {
    readonly toggles: ClineRulesToggles
    readonly complete: boolean
}

export interface ExternalRulesRefresh {
    windsurfLocalToggles: ClineRulesToggles
    cursorLocalToggles: ClineRulesToggles
    agentsLocalToggles: ClineRulesToggles
    discovered: {
        windsurfRules: ExternalRuleDiscovery
        cursorRules: ExternalRuleDiscovery
        agentsRules: ExternalRuleDiscovery
    }
}

/**
 * Refreshes the toggles for windsurf, cursor, and agents rules.
 *
 * Discovery is read-only: it reports what exists on disk and resolves the
 * effective state against stored preferences in memory. Persisting a preference
 * is reserved for explicit user toggles, so this stays off the storage write
 * path and never contends for the cross-process settings lock.
 */
export async function refreshExternalRulesToggles(
    controller: Controller,
    workingDirectory: string,
): Promise<ExternalRulesRefresh> {
    const startedAt = performance.now()
    // local windsurf toggles
    const localWindsurfRulesFilePath = path.resolve(workingDirectory, GlobalFileNames.windsurfRules)
    const windsurfScan = await scanRuleToggles(localWindsurfRulesFilePath, {})
    const updatedLocalWindsurfToggles = resolveCapabilityToggles(controller.stateManager, "windsurfRules", windsurfScan.toggles)

    // cursor has two valid locations for rules files, so we need to check both and combine
    // each scan drops whichever rules files are not in its own path, but combining the results avoids data loss
    let localCursorRulesFilePath = path.resolve(workingDirectory, GlobalFileNames.cursorRulesDir)
    const cursorDirScan = await scanRuleToggles(localCursorRulesFilePath, {}, ".mdc")

    localCursorRulesFilePath = path.resolve(workingDirectory, GlobalFileNames.cursorRulesFile)
    const cursorFileScan = await scanRuleToggles(localCursorRulesFilePath, {})

    const discoveredCursor = combineRuleToggles(cursorDirScan.toggles, cursorFileScan.toggles)
    const updatedLocalCursorToggles = resolveCapabilityToggles(controller.stateManager, "cursorRules", discoveredCursor)

    // local agents toggles
    const localAgentsRulesFilePath = path.resolve(workingDirectory, GlobalFileNames.agentsRulesFile)
    const agentsScan = await scanRuleToggles(localAgentsRulesFilePath, {})
    const updatedLocalAgentsToggles = resolveCapabilityToggles(controller.stateManager, "agentsRules", agentsScan.toggles)
    recordPerfPhase(
        PerfDomain.Capability,
        "external_rules_refresh",
        performance.now() - startedAt,
        {
            windsurf: Object.keys(updatedLocalWindsurfToggles).length,
            cursor: Object.keys(updatedLocalCursorToggles).length,
            agents: Object.keys(updatedLocalAgentsToggles).length,
        },
        { taskId: controller.task?.taskId },
    )
    if (Logger.isDebugEnabled()) {
        Logger.debug(
            `[CapabilityPerf] phase=external_rules_refresh taskId=${controller.task?.taskId ?? "none"} durationMs=${Math.round(performance.now() - startedAt)} windsurf=${Object.keys(updatedLocalWindsurfToggles).length} cursor=${Object.keys(updatedLocalCursorToggles).length} agents=${Object.keys(updatedLocalAgentsToggles).length}`,
        )
    }

    return {
        windsurfLocalToggles: updatedLocalWindsurfToggles,
        cursorLocalToggles: updatedLocalCursorToggles,
        agentsLocalToggles: updatedLocalAgentsToggles,
        // The raw scans say which files exist; the resolved maps above already
        // fold in the user's overrides and cannot answer that question. Cursor
        // reads from two roots, so one unreadable root taints its result.
        discovered: {
            windsurfRules: { toggles: windsurfScan.toggles, complete: windsurfScan.complete },
            cursorRules: { toggles: discoveredCursor, complete: cursorDirScan.complete && cursorFileScan.complete },
            agentsRules: { toggles: agentsScan.toggles, complete: agentsScan.complete },
        },
    }
}

/**
 * Gather formatted windsurf rules
 */
export const getLocalWindsurfRules = async (cwd: string, toggles: ClineRulesToggles, workspaceName = path.basename(cwd)) => {
    const windsurfRulesFilePath = path.resolve(cwd, GlobalFileNames.windsurfRules)

    let windsurfRulesFileInstructions: string | undefined

    if (await fileExistsAtPath(windsurfRulesFilePath)) {
        if (!(await isDirectory(windsurfRulesFilePath))) {
            try {
                if (windsurfRulesFilePath in toggles && toggles[windsurfRulesFilePath] !== false) {
                    // Shared bytes: a request that changes nothing re-reads no rule file.
                    const ruleFileContent = (await getRuleSourceCache().readRuleFile(windsurfRulesFilePath)).raw
                    if (ruleFileContent) {
                        windsurfRulesFileInstructions = formatResponse.windsurfRulesLocalFileInstructions(
                            workspaceName,
                            ruleFileContent,
                        )
                    }
                }
            } catch {
                Logger.error(`Failed to read .windsurfrules file at ${windsurfRulesFilePath}`)
            }
        }
    }

    return windsurfRulesFileInstructions
}

/**
 * Gather formatted cursor rules, which can come from two sources
 */
export const getLocalCursorRules = async (cwd: string, toggles: ClineRulesToggles, workspaceName = path.basename(cwd)) => {
    // we first check for the .cursorrules file
    const cursorRulesFilePath = path.resolve(cwd, GlobalFileNames.cursorRulesFile)
    let cursorRulesFileInstructions: string | undefined

    if (await fileExistsAtPath(cursorRulesFilePath)) {
        if (!(await isDirectory(cursorRulesFilePath))) {
            try {
                if (cursorRulesFilePath in toggles && toggles[cursorRulesFilePath] !== false) {
                    // Shared bytes: a request that changes nothing re-reads no rule file.
                    const ruleFileContent = (await getRuleSourceCache().readRuleFile(cursorRulesFilePath)).raw
                    if (ruleFileContent) {
                        cursorRulesFileInstructions = formatResponse.cursorRulesLocalFileInstructions(
                            workspaceName,
                            ruleFileContent,
                        )
                    }
                }
            } catch {
                Logger.error(`Failed to read .cursorrules file at ${cursorRulesFilePath}`)
            }
        }
    }

    // we then check for the .cursor/rules dir
    const cursorRulesDirPath = path.resolve(cwd, GlobalFileNames.cursorRulesDir)
    let cursorRulesDirInstructions: string | undefined

    if (await fileExistsAtPath(cursorRulesDirPath)) {
        if (await isDirectory(cursorRulesDirPath)) {
            try {
                // Reuse the same enumeration `scanRuleToggles` just published for this root.
                const rulesFiles = await listRuleDirectory(cursorRulesDirPath, ".mdc")
                const rulesFilesTotalContent = await getRuleFilesTotalContent(rulesFiles, cwd, toggles)
                if (rulesFilesTotalContent) {
                    cursorRulesDirInstructions = formatResponse.cursorRulesLocalDirectoryInstructions(
                        workspaceName,
                        rulesFilesTotalContent,
                    )
                }
            } catch {
                Logger.error(`Failed to read .cursor/rules directory at ${cursorRulesDirPath}`)
            }
        }
    }

    return [cursorRulesFileInstructions, cursorRulesDirInstructions]
}

/** Gather the workspace-root AGENTS.md. Nested files are resolved lazily for tool target scopes. */
export const getLocalAgentsRules = async (cwd: string, toggles: ClineRulesToggles, workspaceName = path.basename(cwd)) => {
    const agentsRulesFilePath = path.resolve(cwd, GlobalFileNames.agentsRulesFile)

    if (agentsRulesFilePath in toggles && toggles[agentsRulesFilePath] === false) {
        return undefined
    }
    if (!(await fileExistsAtPath(agentsRulesFilePath)) || (await isDirectory(agentsRulesFilePath))) {
        return undefined
    }

    try {
        // Shared bytes: a request that changes nothing re-reads no rule file.
        const content = (await getRuleSourceCache().readRuleFile(agentsRulesFilePath)).raw
        if (!content) return undefined
        return formatResponse.agentsRulesLocalFileInstructions(
            workspaceName,
            `## ${GlobalFileNames.agentsRulesFile}\n\n${content}`,
        )
    } catch (error) {
        Logger.error(`Failed to read AGENTS.md file at ${agentsRulesFilePath}:`, error)
        return undefined
    }
}

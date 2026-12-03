import {
    ActivatedConditionalRule,
    getRemoteRulesTotalContentWithMetadata,
    getRuleFilesTotalContentWithMetadata,
    listRuleDirectory,
    RULE_SOURCE_PREFIX,
    RuleLoadResultWithInstructions,
    scanRuleToggles,
} from "@core/context/instructions/user-instructions/rule-helpers"
import { formatResponse } from "@core/prompts/responses"
import { ensureRulesDirectoryExists, GlobalFileNames } from "@core/storage/disk"
import { StateManager } from "@core/storage/StateManager"
import { resolveCapabilityToggles } from "@core/storage/settings/capability-toggle-store"
import { ClineRulesToggles } from "@shared/cline-rules"
import { fileExistsAtPath, isDirectory } from "@utils/fs"
import path from "path"
import { Controller } from "@/core/controller"
import { Logger } from "@/shared/services/Logger"
import { getRuleSourceCache } from "./RuleSourceCache"
import { evaluateRuleConditionals, type RuleEvaluationContext } from "./rule-conditionals"

export const getGlobalClineRules = async (
    globalClineRulesFilePath: string,
    toggles: ClineRulesToggles,
    opts?: { evaluationContext?: RuleEvaluationContext; remoteToggles?: ClineRulesToggles },
): Promise<RuleLoadResultWithInstructions> => {
    let combinedContent = ""
    const activatedConditionalRules: ActivatedConditionalRule[] = []

    // 1. Get file-based rules
    if (await fileExistsAtPath(globalClineRulesFilePath)) {
        if (await isDirectory(globalClineRulesFilePath)) {
            try {
                const rulesFilePaths = await listRuleDirectory(globalClineRulesFilePath)
                // Note: ruleNamePrefix explicitly set to "global" for clarity (matches the default)
                const rulesFilesTotal = await getRuleFilesTotalContentWithMetadata(
                    rulesFilePaths,
                    globalClineRulesFilePath,
                    toggles,
                    {
                        evaluationContext: opts?.evaluationContext,
                        ruleNamePrefix: "global",
                    },
                )
                if (rulesFilesTotal.content) {
                    combinedContent = rulesFilesTotal.content
                    activatedConditionalRules.push(...rulesFilesTotal.activatedConditionalRules)
                }
            } catch {
                Logger.error(`Failed to read .clinerules directory at ${globalClineRulesFilePath}`)
            }
        } else {
            Logger.error(`${globalClineRulesFilePath} is not a directory`)
        }
    }

    // 2. Append remote config rules
    const stateManager = StateManager.get()
    const remoteConfigSettings = stateManager.getRemoteConfigSettings()
    const remoteRules = remoteConfigSettings.remoteGlobalRules || []
    const remoteToggles = opts?.remoteToggles ?? stateManager.getGlobalStateKey("remoteRulesToggles") ?? {}
    const remoteResult = getRemoteRulesTotalContentWithMetadata(remoteRules, remoteToggles, {
        evaluationContext: opts?.evaluationContext,
    })
    if (remoteResult.content) {
        if (combinedContent) combinedContent += "\n\n"
        combinedContent += remoteResult.content
        activatedConditionalRules.push(...remoteResult.activatedConditionalRules)
    }

    // 3. Return formatted instructions
    if (!combinedContent) {
        return { instructions: undefined, activatedConditionalRules: [] }
    }

    return {
        instructions: formatResponse.clineRulesGlobalDirectoryInstructions(globalClineRulesFilePath, combinedContent),
        activatedConditionalRules,
    }
}

export const getLocalClineRules = async (
    cwd: string,
    toggles: ClineRulesToggles,
    workspaceName: string,
    opts?: { evaluationContext?: RuleEvaluationContext },
): Promise<RuleLoadResultWithInstructions> => {
    const clineRulesFilePath = path.resolve(cwd, GlobalFileNames.agentsRulesDir)

    let instructions: string | undefined
    const activatedConditionalRules: ActivatedConditionalRule[] = []

    if (await fileExistsAtPath(clineRulesFilePath)) {
        if (await isDirectory(clineRulesFilePath)) {
            try {
                // .agents/rules/ only contains rule files — no subdirectories to exclude
                const rulesFilePaths = await listRuleDirectory(clineRulesFilePath)

                const rulesFilesTotal = await getRuleFilesTotalContentWithMetadata(rulesFilePaths, cwd, toggles, {
                    evaluationContext: opts?.evaluationContext,
                    ruleNamePrefix: "workspace",
                })
                if (rulesFilesTotal.content) {
                    instructions = formatResponse.clineRulesLocalDirectoryInstructions(workspaceName, rulesFilesTotal.content)
                    activatedConditionalRules.push(...rulesFilesTotal.activatedConditionalRules)
                }
            } catch {
                Logger.error(`Failed to read .agents/rules directory at ${clineRulesFilePath}`)
            }
        } else {
            try {
                if (clineRulesFilePath in toggles && toggles[clineRulesFilePath] !== false) {
                    // One read per unchanged file: the snapshot already carries the trimmed
                    // bytes and parsed frontmatter, so a watcher-silent request re-reads nothing.
                    const snapshot = await getRuleSourceCache().readRuleFile(clineRulesFilePath)
                    const raw = snapshot.raw
                    if (raw) {
                        // Keep single-file rules behavior consistent with directory/remote rules:
                        // - Parse YAML frontmatter (fail-open on parse errors)
                        // - Evaluate conditionals against the request's evaluation context
                        if (snapshot.hadFrontmatter && snapshot.parseError) {
                            // Fail-open: preserve the raw contents so the LLM can still see the author's intent.
                            instructions = formatResponse.clineRulesLocalFileInstructions(workspaceName, raw)
                        } else {
                            const { passed, matchedConditions } = evaluateRuleConditionals(
                                snapshot.frontmatter as Record<string, unknown>,
                                opts?.evaluationContext ?? {},
                            )
                            if (passed) {
                                instructions = formatResponse.clineRulesLocalFileInstructions(workspaceName, snapshot.body.trim())
                                if (snapshot.hadFrontmatter && Object.keys(matchedConditions).length > 0) {
                                    activatedConditionalRules.push({
                                        name: `${RULE_SOURCE_PREFIX.workspace}:${GlobalFileNames.agentsRulesDir}`,
                                        matchedConditions,
                                    })
                                }
                            }
                        }
                    }
                }
            } catch {
                Logger.error(`Failed to read .agents/rules file at ${clineRulesFilePath}`)
            }
        }
    }

    return { instructions, activatedConditionalRules }
}

export async function refreshClineRulesToggles(
    controller: Controller,
    workingDirectory: string,
): Promise<{
    globalToggles: ClineRulesToggles
    localToggles: ClineRulesToggles
    discoveredGlobalToggles: ClineRulesToggles
    globalScanComplete: boolean
    discoveredLocalToggles: ClineRulesToggles
    localScanComplete: boolean
}> {
    // Discovery is read-only: scan the rule directories and resolve the effective
    // state against the stored preferences in memory. Persisting a preference is
    // reserved for explicit user toggles, so this stays off the storage write path
    // and never contends for the cross-process settings lock.
    const globalClineRulesFilePath = await ensureRulesDirectoryExists()
    const globalScan = await scanRuleToggles(globalClineRulesFilePath, {})
    const updatedGlobalToggles = resolveCapabilityToggles(controller.stateManager, "rules", globalScan.toggles)

    // Local toggles
    const localClineRulesFilePath = path.resolve(workingDirectory, GlobalFileNames.agentsRulesDir)
    // .agents/rules/ only contains rule files — no subdirectories to exclude
    const localScan = await scanRuleToggles(localClineRulesFilePath, {})
    const updatedLocalToggles = resolveCapabilityToggles(controller.stateManager, "rules", localScan.toggles)

    return {
        globalToggles: updatedGlobalToggles,
        localToggles: updatedLocalToggles,
        // The raw scans are what the state push needs: they say which rules exist,
        // while the resolved maps already fold in the user's overrides.
        discoveredGlobalToggles: globalScan.toggles,
        globalScanComplete: globalScan.complete,
        discoveredLocalToggles: localScan.toggles,
        localScanComplete: localScan.complete,
    }
}

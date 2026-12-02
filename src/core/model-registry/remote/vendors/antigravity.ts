import os from "node:os"
import { readApiProfiles } from "@core/controller/file/getApiProfiles"
import {
    AntigravityAcpClient,
    extractModelsFromConfigOptions,
    extractPerModelEffortLevels,
    extractThoughtLevelFromConfigOptions,
    isAuthRequiredError,
    probeAntigravityBinary,
    sanitizeAcpText,
} from "@integrations/antigravity-acp"
import { ApiFormat } from "@shared/proto/dline/models/metadata"
import {
    ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW,
    ANTIGRAVITY_DEFAULT_MAX_TOKENS,
    resolveDefaultAntigravityEffortLevels,
} from "@shared/providers/antigravity-model-info"
import type { ModelInfo } from "@shared/providers/types"
import { Logger } from "@shared/services/Logger"
import type { ProviderRemoteContext, ProviderRemoteSource } from "../model-source"

/**
 * Discovers models exposed by the local Antigravity CLI (`agy acp`) via `session/new` configOptions.
 */
export class AntigravityModelSource implements ProviderRemoteSource {
    readonly providerId = "antigravity"
    readonly providerName = "Antigravity"
    readonly requiresApiKey = false
    readonly reconciliation = "replace" as const
    readonly billingMode = "subscription"

    async fetchModels(context: ProviderRemoteContext): Promise<Record<string, ModelInfo>> {
        if (context.signal?.aborted) {
            return {}
        }

        let binaryPath: string | undefined = context.vendorCredentials?.binaryPath
        if (!binaryPath && context.profileId) {
            try {
                const profile = readApiProfiles().find((candidate) => candidate.id === context.profileId)
                binaryPath = profile?.antigravity?.binaryPath
            } catch {
                // Profiles file may not be initialized in standalone test runs.
            }
        }

        const probe = await probeAntigravityBinary(binaryPath)
        if (!probe.found || !probe.binaryPath || !probe.meetsMinVersion) {
            Logger.debug(`[AntigravityModelSource] Discovery skipped: ${probe.error ?? "CLI unavailable or unsupported version"}`)
            return {}
        }

        const cwd = os.tmpdir()
        const client = new AntigravityAcpClient(probe.binaryPath, {
            binaryPath: probe.binaryPath,
            mode: "provider",
            cwd,
            includeDefaultCustomizations: false,
        })

        try {
            await client.initialize({ enableTerminalAuth: true })
            const session = await client.newSession({ cwd })
            const extraction = extractModelsFromConfigOptions(session.configOptions)
            const thoughtLevel = extractThoughtLevelFromConfigOptions(session.configOptions)
            const perModelEfforts = extractPerModelEffortLevels(session, extraction.models)
            await client.closeSession(session.sessionId)

            const disableValues = new Set(["none", "off", "disabled", "0"])
            const advertisedEfforts = thoughtLevel.options
                .map((opt) => opt.value)
                .filter((value) => value.length > 0 && !disableValues.has(value.toLowerCase()))
            const advertisedCanDisable = thoughtLevel.options.some((opt) => disableValues.has(opt.value.toLowerCase()))

            const models: Record<string, ModelInfo> = {}
            for (const item of extraction.models) {
                const explicitEfforts = perModelEfforts.get(item.id)
                if (explicitEfforts !== undefined && explicitEfforts.length === 0) {
                    models[item.id] = {
                        id: item.id,
                        name: item.name,
                        ...(item.description ? { description: item.description } : {}),
                        apiFormats: [ApiFormat.ACP],
                        capabilities: {
                            supportsTools: false,
                            supportsReasoning: false,
                            supportsImages: true,
                            supportsPromptCache: true,
                            contextWindow: ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW,
                            maxTokens: ANTIGRAVITY_DEFAULT_MAX_TOKENS,
                            thinking: {
                                supported: false,
                                effortLevels: [],
                            },
                        },
                    }
                    continue
                }

                const effortLevels =
                    explicitEfforts && explicitEfforts.length > 0
                        ? [...explicitEfforts]
                        : advertisedEfforts.length > 0
                          ? advertisedEfforts
                          : resolveDefaultAntigravityEffortLevels(item.id)
                const defaultEffort =
                    thoughtLevel.currentValue && effortLevels.includes(thoughtLevel.currentValue)
                        ? thoughtLevel.currentValue
                        : undefined
                const defaultEnabled = !(thoughtLevel.currentValue && disableValues.has(thoughtLevel.currentValue.toLowerCase()))

                models[item.id] = {
                    id: item.id,
                    name: item.name,
                    ...(item.description ? { description: item.description } : {}),
                    apiFormats: [ApiFormat.ACP],
                    capabilities: {
                        supportsTools: false,
                        supportsReasoning: true,
                        supportsImages: true,
                        supportsPromptCache: true,
                        contextWindow: ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW,
                        maxTokens: ANTIGRAVITY_DEFAULT_MAX_TOKENS,
                        thinking: {
                            supported: true,
                            mode: "effort",
                            effortLevels,
                            defaultEnabled,
                            ...(defaultEffort ? { defaultEffort } : {}),
                            canDisable: advertisedCanDisable,
                        },
                    },
                }
            }
            return models
        } catch (error) {
            if (isAuthRequiredError(error)) {
                Logger.debug("[AntigravityModelSource] Antigravity CLI is not signed in; returning empty model catalog")
            } else {
                Logger.warn(
                    `[AntigravityModelSource] Model discovery failed: ${sanitizeAcpText(error instanceof Error ? error.message : String(error))}`,
                )
            }
            return {}
        } finally {
            await client.dispose()
        }
    }
}

export const antigravityModelSource = new AntigravityModelSource()

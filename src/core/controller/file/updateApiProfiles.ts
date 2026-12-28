/**
 * Handler for updateApiProfiles RPC.
 *
 * Writes ApiProfile configurations to ~/.dline/data/settings/api_profiles.json.
 */

import { isDeepStrictEqual } from "node:util"
import { validateModelPricing } from "@core/api/billing"
import { ModelRegistry } from "@core/model-registry/ModelRegistry"
import { OrchestratorController } from "@core/orchestrator/OrchestratorController"
import { applyCatalogMutation } from "@core/profiles/ProfileCatalogRepository"
import { getProfileCatalogRepository } from "@core/profiles/profile-catalog-runtime"
import {
    advanceProfileCatalogRevision,
    getProfileCatalogBaseline,
    recordProfileCatalogBaseline,
} from "@core/profiles/profile-catalog-state"
import { type ApiKeyEntry, getAllApiKeys, setApiKeysBatch } from "@core/storage/secrets"
import { Empty } from "@shared/proto/dline/common"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { ImageGenerationSource, UpdateApiProfilesRequest } from "@shared/proto/dline/profile"
import { resolveProfileCatalogKey, resolveProfileOverrides } from "@shared/providers/profile-model-info"
import { Logger } from "@shared/services/Logger"
import type { Controller } from ".."
import { applyRegistryModelDefaults, normalizeApiProfile } from "./getApiProfiles"
import { readImageGenerationProfiles } from "./imageGenerationProfiles"
import { reconcileOpenAiCodexProfileAuth } from "./openAiCodexProfileAuthLifecycle"
import { reconcileXaiGrokAuth } from "./xaiGrokAuthLifecycle"

let updateApiProfilesQueue: Promise<Empty> = Promise.resolve(Empty.create({}))

/** Persist a Profile Catalog mutation without replacing a running Task handler. */
export async function updateApiProfiles(controller: Controller, request: UpdateApiProfilesRequest): Promise<Empty> {
    const nextUpdate = updateApiProfilesQueue.then(
        () => updateApiProfilesImpl(controller, request),
        () => updateApiProfilesImpl(controller, request),
    )
    updateApiProfilesQueue = nextUpdate.catch(() => Empty.create({}))
    return nextUpdate
}

function buildApiKeyChanges(
    previous: readonly ApiProfile[],
    profiles: readonly ApiProfile[],
    clearApiKeyProfileIds: ReadonlySet<string>,
): Record<string, ApiKeyEntry | undefined> {
    const nextIds = new Set(profiles.map((profile) => profile.id))
    const storedKeys = getAllApiKeys()
    const changes: Record<string, ApiKeyEntry | undefined> = {}

    for (const oldProfile of previous) {
        if (!nextIds.has(oldProfile.id)) changes[oldProfile.id] = undefined
    }
    for (const profile of profiles) {
        const stored = storedKeys[profile.id]
        if (clearApiKeyProfileIds.has(profile.id)) {
            profile.apiKey = ""
            if (stored) changes[profile.id] = undefined
        } else if (profile.apiKey) {
            if (!stored || stored.apiKey !== profile.apiKey || stored.name !== profile.name) {
                changes[profile.id] = { apiKey: profile.apiKey, name: profile.name }
            }
        } else if (stored && stored.name !== profile.name) {
            changes[profile.id] = { apiKey: stored.apiKey, name: profile.name }
        }
    }
    return changes
}

async function publishCommittedCatalog(controller: Controller, previous: ApiProfile[], profiles: ApiProfile[]): Promise<void> {
    recordProfileCatalogBaseline(controller, profiles)
    advanceProfileCatalogRevision()

    let orchestrator: OrchestratorController
    try {
        orchestrator = OrchestratorController.getInstance()
    } catch (error) {
        // Standalone controller tests and hosts may not initialize the orchestrator.
        Logger.warn("[updateApiProfiles] Profile change broadcast unavailable; updating current controller", error)
        await controller.postStateToWebview?.()
        return
    }

    await orchestrator.profileChanges.publish(previous, profiles)
}

function validatePricingEdits(baseline: readonly ApiProfile[], requested: readonly ApiProfile[]): void {
    // Validate only explicit edits. An untouched legacy declaration must not
    // prevent an unrelated Profile change; removing an override inherits catalog pricing.
    for (const profile of requested) {
        const pricing = resolveProfileOverrides(profile).pricing
        const before = baseline.find((entry) => entry.id === profile.id && entry.provider === profile.provider)
        if (pricing === undefined || (before && isDeepStrictEqual(pricing, resolveProfileOverrides(before).pricing))) continue
        const issues = validateModelPricing(pricing, { allowUnknown: false })
        if (issues.length > 0) {
            throw new Error(`Invalid pricing: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`)
        }
    }
}

/** Resolve a plan or region switch against the destination, not the Webview's old Profile. */
export function applyModelSelection(previous: ApiProfile | undefined, profile: ApiProfile): void {
    const key = resolveProfileCatalogKey(profile)
    if (previous && previous.provider === profile.provider && resolveProfileCatalogKey(previous) !== key) {
        const target = ModelRegistry.getInstance().getProviderCatalog(key)
        if (profile.modelId === previous.modelId) {
            if (!target || !Object.hasOwn(target.models, profile.modelId)) {
                profile.modelId = target?.defaultModelId || Object.keys(target?.models ?? {})[0] || ""
            }
            profile.modelInfo = target?.models[profile.modelId]
        }
    }
    applyRegistryModelDefaults([profile])
    if (!profile.imageModelId && profile.imageSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_INDEPENDENT) {
        const target = readImageGenerationProfiles().find((entry) => entry.enabled && entry.id === profile.imageProfileId)
        if (target) {
            profile.imageModelId = ModelRegistry.getInstance().getProviderCatalog(target.provider)?.defaultImageModelId ?? ""
        }
    }
}

async function updateApiProfilesImpl(controller: Controller, request: UpdateApiProfilesRequest): Promise<Empty> {
    const requested = request.profiles.map(normalizeApiProfile)
    const registry = ModelRegistry.getInstance()
    if (!registry.isInitialized) await registry.reload()
    const repository = await getProfileCatalogRepository()
    const mutation = request.mutation
    const legacyBaseline = mutation ? undefined : (getProfileCatalogBaseline(controller) ?? (await repository.initialize()))
    if (legacyBaseline) {
        applyRegistryModelDefaults(requested)
        validatePricingEdits(legacyBaseline, requested)
    }
    let previous: ApiProfile[]
    let profiles: ApiProfile[]
    try {
        const commit = mutation
            ? await repository.transact((latest) => {
                  const changed = applyCatalogMutation(latest, requested, mutation)
                  const editedId = mutation.update?.profileId ?? mutation.createProfileId
                  const next = changed.map((entry) => (entry.id === editedId ? normalizeApiProfile(entry) : entry))
                  validatePricingEdits(latest, next)
                  const edited = editedId ? next.find(({ id }) => id === editedId) : undefined
                  if (edited) {
                      const prior = latest.find(({ id }) => id === editedId)
                      applyModelSelection(prior, edited)
                  }
                  return next
              })
            : await repository.mutate(legacyBaseline ?? [], requested)
        previous = commit.previous
        profiles = commit.profiles
    } catch (error) {
        Logger.error("[updateApiProfiles] Failed to commit Profile Catalog:", error)
        throw new Error("Failed to save Profile Catalog", { cause: error })
    }

    try {
        await reconcileOpenAiCodexProfileAuth(previous, profiles)
        await reconcileXaiGrokAuth(previous, profiles)
    } catch {
        await publishCommittedCatalog(controller, previous, profiles)
        Logger.error("[updateApiProfiles] Profile Catalog was saved but OAuth profile cleanup failed.")
        throw new Error("Profile Catalog was saved, but OAuth profile cleanup could not be completed")
    }

    const clearKeyIds = mutation
        ? request.clearApiKeyProfileIds.filter(
              (id) => id === mutation.update?.profileId && mutation.update.fields.includes("apiKey"),
          )
        : request.clearApiKeyProfileIds
    const keyChanges = buildApiKeyChanges(previous, profiles, new Set(clearKeyIds))
    try {
        await setApiKeysBatch(keyChanges)
    } catch (error) {
        await publishCommittedCatalog(controller, previous, profiles)
        Logger.error("[updateApiProfiles] Profile Catalog was saved but API key persistence failed:", error)
        throw new Error("Profile Catalog was saved, but API keys could not be persisted", { cause: error })
    }

    Logger.log(`[updateApiProfiles] Saved ${profiles.length} profile(s)`)
    await publishCommittedCatalog(controller, previous, profiles)
    return Empty.create({})
}

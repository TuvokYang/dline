import { randomUUID } from "node:crypto"
import path from "node:path"
import { getDlineDataDir } from "@/core/storage/disk"
import { XaiGrokAuthRepository, type XaiGrokOAuthCredentials } from "@/core/storage/secrets"
import {
    type CompleteOAuthPastedValueInput,
    FileOAuthFlowLease,
    LocalOAuthFlowCoordinator,
    type OAuthAuthorizationStrategy,
    OAuthFlowError,
    type OAuthFlowLease,
    type OAuthFlowStarted,
} from "@/services/oauth"
import { openExternal } from "@/utils/env"
import { resolveXaiGrokRuntimeConfig } from "./runtime-config"
import {
    type XaiGrokCredentialContext,
    type XaiGrokProfileAuthStatus,
    type XaiGrokRefreshStrategy,
    XaiGrokSessionRegistry,
} from "./session"
import { type XaiGrokAccountIdentity, XaiGrokOAuthStrategy } from "./strategy"

export * from "./session"
export * from "./strategy"

type XaiGrokManagerStrategy = OAuthAuthorizationStrategy<XaiGrokOAuthCredentials> & XaiGrokRefreshStrategy

export interface XaiGrokAuthorizationFlow {
    flowId: string
    profileId: string
    authorizationUrl: string
    redirectUri: string
    expiresAtMs: number
    browserOpenStatus: "opened" | "failed"
}

export type XaiGrokFlowOutcomeStatus = "completed" | "cancelled" | "timed-out" | "failed"

export interface XaiGrokAuthorizationFlowOutcome {
    flowId: string
    profileId: string
    status: XaiGrokFlowOutcomeStatus
    endedAtMs: number
}

export type XaiGrokRuntimeMutationReason = "credential-saved" | "credential-cleared" | "reauthentication-required"

export interface XaiGrokRuntimeMutationEvent {
    profileId: string
    reason: XaiGrokRuntimeMutationReason
    revision: number
}

export type XaiGrokRuntimeMutationListener = (event: XaiGrokRuntimeMutationEvent) => void | Promise<void>

export interface XaiGrokOAuthManagerOptions {
    repository?: XaiGrokAuthRepository
    strategy?: XaiGrokManagerStrategy
    lease?: OAuthFlowLease
    openExternal?: (authorizationUrl: string) => Promise<void>
    timeoutMs?: number
}

/**
 * Profile-targeted Grok Subscription OAuth application service.
 *
 * Delegates token storage and refresh locking to {@link XaiGrokSessionRegistry}
 * and shares the provider-neutral {@link LocalOAuthFlowCoordinator} for browser
 * loopback and manual paste completion.
 */
export class XaiGrokOAuthManager {
    readonly sessions: XaiGrokSessionRegistry
    private readonly coordinator: LocalOAuthFlowCoordinator<XaiGrokOAuthCredentials>
    private readonly generations = new Map<string, number>()
    private readonly mutationTails = new Map<string, Promise<void>>()
    private readonly runtimeRevisions = new Map<string, number>()
    private readonly runtimeMutationListeners = new Set<XaiGrokRuntimeMutationListener>()
    private readonly publishedReauthenticationRequired = new Set<string>()
    private readonly lastFlowOutcomes = new Map<string, XaiGrokAuthorizationFlowOutcome>()
    private activeFlow:
        | ({ flowId: string; profileId: string; generation: number } & Partial<
              Omit<XaiGrokAuthorizationFlow, "flowId" | "profileId">
          >)
        | undefined

    constructor(options: XaiGrokOAuthManagerOptions = {}) {
        const strategy = options.strategy ?? new XaiGrokOAuthStrategy()
        const repository = options.repository ?? new XaiGrokAuthRepository()
        this.sessions = new XaiGrokSessionRegistry({ repository, strategy })
        this.coordinator = new LocalOAuthFlowCoordinator(strategy, {
            lease: options.lease ?? new FileOAuthFlowLease(path.join(getDlineDataDir(), "oauth", "local-oauth-flow.json")),
            openExternal: options.openExternal ?? openExternal,
            onCredential: ({ flowId, profileId, credential }) => this.persistFlowCredential(flowId, profileId, credential),
            timeoutMs: options.timeoutMs,
        })
    }

    async getCredentialContext(profileId: string): Promise<XaiGrokCredentialContext | null> {
        const context = await this.sessions.getCredentialContext(profileId)
        await this.publishReauthenticationRequiredIfNeeded(profileId, context)
        return context
    }

    async getAccountIdentity(profileId: string): Promise<XaiGrokAccountIdentity | null> {
        return this.sessions.getAccountIdentity(profileId)
    }

    async forceRefreshCredentialContext(profileId: string): Promise<XaiGrokCredentialContext | null> {
        const context = await this.sessions.forceRefreshCredentialContext(profileId)
        await this.publishReauthenticationRequiredIfNeeded(profileId, context)
        return context
    }

    async getAuthStatus(profileId: string): Promise<XaiGrokProfileAuthStatus> {
        return this.sessions.getAuthStatus(profileId)
    }

    async isAuthenticated(profileId: string): Promise<boolean> {
        return this.sessions.isAuthenticated(profileId)
    }

    getActiveAuthorizationFlow(profileId: string): XaiGrokAuthorizationFlow | undefined {
        const flow = this.activeFlow
        if (
            flow?.profileId !== profileId ||
            !flow.authorizationUrl ||
            !flow.redirectUri ||
            flow.expiresAtMs === undefined ||
            !flow.browserOpenStatus
        ) {
            return undefined
        }
        return {
            profileId: flow.profileId,
            flowId: flow.flowId,
            authorizationUrl: flow.authorizationUrl,
            redirectUri: flow.redirectUri,
            expiresAtMs: flow.expiresAtMs,
            browserOpenStatus: flow.browserOpenStatus,
        }
    }

    getLastAuthorizationFlowOutcome(profileId: string): XaiGrokAuthorizationFlowOutcome | undefined {
        return this.lastFlowOutcomes.get(profileId)
    }

    subscribeToRuntimeMutations(listener: XaiGrokRuntimeMutationListener): () => void {
        this.runtimeMutationListeners.add(listener)
        return () => this.runtimeMutationListeners.delete(listener)
    }

    getRuntimeRevision(profileId: string): number {
        return this.runtimeRevisions.get(profileId) ?? 0
    }

    async saveCredentials(profileId: string, credentials: XaiGrokOAuthCredentials): Promise<void> {
        this.advanceGeneration(profileId)
        await this.withProfileMutation(profileId, async () => {
            await this.sessions.saveCredential(profileId, credentials)
        })
        this.publishedReauthenticationRequired.delete(profileId)
        await this.publishRuntimeMutation(profileId, "credential-saved")
    }

    async clearCredentials(profileId: string): Promise<void> {
        this.advanceGeneration(profileId)
        const activeFlow = this.activeFlow?.profileId === profileId ? this.activeFlow : undefined
        if (activeFlow) await this.cancelCoordinatorFlow(activeFlow.profileId, activeFlow.flowId)
        await this.withProfileMutation(profileId, async () => {
            await this.sessions.clearCredential(profileId)
        })
        this.publishedReauthenticationRequired.delete(profileId)
        await this.publishRuntimeMutation(profileId, "credential-cleared")
    }

    async startAuthorizationFlow(profileId: string): Promise<OAuthFlowStarted<XaiGrokOAuthCredentials>> {
        if (this.activeFlow) {
            throw new OAuthFlowError("FLOW_ALREADY_IN_PROGRESS", "An OAuth authorization flow is already active.")
        }
        const flowId = randomUUID()
        const generation = this.advanceGeneration(profileId)
        this.lastFlowOutcomes.delete(profileId)
        this.activeFlow = { flowId, profileId, generation }
        try {
            const started = await this.coordinator.startFlow({ profileId, flowId })
            if (this.activeFlow?.flowId === flowId) {
                this.activeFlow = {
                    flowId,
                    profileId,
                    generation,
                    authorizationUrl: started.authorizationUrl,
                    redirectUri: started.redirectUri,
                    expiresAtMs: started.expiresAtMs,
                    browserOpenStatus: started.browserOpenStatus,
                }
            }
            void started.result
                .then(
                    () => this.recordFlowOutcome(profileId, flowId, "completed"),
                    (error: unknown) =>
                        this.recordFlowOutcome(
                            profileId,
                            flowId,
                            error instanceof OAuthFlowError && error.code === "FLOW_TIMED_OUT"
                                ? "timed-out"
                                : error instanceof OAuthFlowError && error.code === "FLOW_CANCELLED"
                                  ? "cancelled"
                                  : "failed",
                        ),
                )
                .finally(() => {
                    if (this.activeFlow?.flowId === started.flowId) this.activeFlow = undefined
                })
            return started
        } catch (error) {
            if (this.activeFlow?.flowId === flowId) this.activeFlow = undefined
            throw error
        }
    }

    async reopenAuthorizationFlow(profileId: string, flowId: string): Promise<XaiGrokAuthorizationFlow> {
        const reopened = await this.coordinator.reopenFlow({ profileId, flowId })
        if (this.activeFlow?.flowId === flowId && this.activeFlow.profileId === profileId) {
            this.activeFlow = {
                ...this.activeFlow,
                authorizationUrl: reopened.authorizationUrl,
                redirectUri: reopened.redirectUri,
                expiresAtMs: reopened.expiresAtMs,
                browserOpenStatus: reopened.browserOpenStatus,
            }
        }
        return {
            flowId: reopened.flowId,
            profileId: reopened.profileId,
            authorizationUrl: reopened.authorizationUrl,
            redirectUri: reopened.redirectUri,
            expiresAtMs: reopened.expiresAtMs,
            browserOpenStatus: reopened.browserOpenStatus,
        }
    }

    async completeFromPastedValue(input: CompleteOAuthPastedValueInput): Promise<void> {
        try {
            await this.coordinator.completeFromPastedValue(input)
        } catch (error) {
            // If the loopback callback already completed this exact flow before the
            // dialog's status poll closed it, treat manual submission as idempotent success.
            if (
                error instanceof OAuthFlowError &&
                error.code === "FLOW_NOT_FOUND" &&
                this.isFlowAlreadyCompleted(input.profileId, input.flowId)
            ) {
                return
            }
            throw error
        }
    }

    async cancelAuthorizationFlow(profileId: string, flowId?: string): Promise<void> {
        const targetFlow = flowId ? { flowId, profileId } : this.activeFlow?.profileId === profileId ? this.activeFlow : undefined
        if (!targetFlow) return
        this.advanceGeneration(profileId)
        await this.cancelCoordinatorFlow(targetFlow.profileId, targetFlow.flowId)
    }

    async dispose(): Promise<void> {
        if (this.activeFlow) this.advanceGeneration(this.activeFlow.profileId)
        this.activeFlow = undefined
        this.lastFlowOutcomes.clear()
        this.runtimeMutationListeners.clear()
        await this.coordinator.dispose()
    }

    private isFlowAlreadyCompleted(profileId: string, flowId: string): boolean {
        if (this.coordinator.isFlowCompleted(flowId, profileId)) return true
        const outcome = this.lastFlowOutcomes.get(profileId)
        return outcome?.flowId === flowId && outcome.status === "completed"
    }

    private recordFlowOutcome(profileId: string, flowId: string, status: XaiGrokFlowOutcomeStatus): void {
        this.lastFlowOutcomes.set(profileId, { profileId, flowId, status, endedAtMs: Date.now() })
    }

    private async persistFlowCredential(flowId: string, profileId: string, credential: XaiGrokOAuthCredentials): Promise<void> {
        await this.withProfileMutation(profileId, async () => {
            const activeFlow = this.activeFlow
            if (
                !activeFlow ||
                activeFlow.flowId !== flowId ||
                activeFlow.profileId !== profileId ||
                this.currentGeneration(profileId) !== activeFlow.generation
            ) {
                throw new Error("The OAuth authorization flow is no longer current.")
            }
            await this.sessions.saveCredential(profileId, credential)
            this.publishedReauthenticationRequired.delete(profileId)
        })
        await this.publishRuntimeMutation(profileId, "credential-saved")
    }

    private async publishReauthenticationRequiredIfNeeded(
        profileId: string,
        context: XaiGrokCredentialContext | null,
    ): Promise<void> {
        if (context) {
            this.publishedReauthenticationRequired.delete(profileId)
            return
        }
        if ((await this.sessions.getAuthStatus(profileId)) !== "reauthentication-required") return
        if (this.publishedReauthenticationRequired.has(profileId)) return
        this.publishedReauthenticationRequired.add(profileId)
        await this.publishRuntimeMutation(profileId, "reauthentication-required")
    }

    private async publishRuntimeMutation(profileId: string, reason: XaiGrokRuntimeMutationReason): Promise<void> {
        const revision = this.getRuntimeRevision(profileId) + 1
        this.runtimeRevisions.set(profileId, revision)
        await Promise.allSettled([...this.runtimeMutationListeners].map((listener) => listener({ profileId, reason, revision })))
    }

    private advanceGeneration(profileId: string): number {
        const generation = this.currentGeneration(profileId) + 1
        this.generations.set(profileId, generation)
        return generation
    }

    private currentGeneration(profileId: string): number {
        return this.generations.get(profileId) ?? 0
    }

    private async withProfileMutation<T>(profileId: string, operation: () => Promise<T>): Promise<T> {
        const previous = this.mutationTails.get(profileId) ?? Promise.resolve()
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        const tail = previous.catch(() => undefined).then(() => gate)
        this.mutationTails.set(profileId, tail)
        await previous.catch(() => undefined)
        try {
            return await operation()
        } finally {
            release()
            if (this.mutationTails.get(profileId) === tail) this.mutationTails.delete(profileId)
        }
    }

    private async cancelCoordinatorFlow(profileId: string, flowId: string): Promise<void> {
        try {
            await this.coordinator.cancelFlow({ profileId, flowId })
        } catch (error) {
            if (!(error instanceof OAuthFlowError) || (error.code !== "FLOW_NOT_FOUND" && error.code !== "FLOW_TIMED_OUT")) {
                throw error
            }
        } finally {
            if (this.activeFlow?.flowId === flowId) this.activeFlow = undefined
        }
    }
}

async function rejectUnconfiguredE2EOAuth(): Promise<void> {
    throw new OAuthFlowError("BROWSER_OPEN_FAILED", "Grok Subscription OAuth E2E requires an explicit loopback server.")
}

function createDefaultXaiGrokOAuthManager(): XaiGrokOAuthManager {
    const runtimeConfig = resolveXaiGrokRuntimeConfig()
    if (!runtimeConfig.e2eOAuth) {
        return new XaiGrokOAuthManager({
            ...(process.env.E2E_TEST === "true" ? { openExternal: rejectUnconfiguredE2EOAuth } : {}),
        })
    }

    const { authorizationEndpoint, tokenEndpoint, callbackPorts, timeoutMs } = runtimeConfig.e2eOAuth
    return new XaiGrokOAuthManager({
        strategy: new XaiGrokOAuthStrategy({
            configuration: { authorizationEndpoint, tokenEndpoint, ...(callbackPorts ? { callbackPorts } : {}) },
        }),
        openExternal,
        timeoutMs,
    })
}

export const xaiGrokOAuthManager = createDefaultXaiGrokOAuthManager()

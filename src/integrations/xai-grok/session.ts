import {
    parseXaiGrokOAuthCredentials,
    XaiGrokAuthRepository,
    type XaiGrokOAuthCredentials,
} from "@/core/storage/secrets/XaiGrokAuthRepository"
import {
    isXaiGrokCredentialExpired,
    resolveXaiGrokAccountIdentity,
    type XaiGrokAccountIdentity,
    XaiGrokOAuthTokenError,
} from "./strategy"

export type XaiGrokProfileAuthStatus =
    | "missing"
    | "malformed"
    | "authenticated"
    | "refreshable-expired"
    | "reauthentication-required"

export interface XaiGrokCredentialContext {
    accessToken: string
    expires: number
    accountId?: string
    accountType?: string
}

export interface XaiGrokRefreshStrategy {
    refreshCredential(credential: XaiGrokOAuthCredentials): Promise<XaiGrokOAuthCredentials>
}

export type XaiGrokSessionErrorCode = "REFRESH_FAILED"

export class XaiGrokSessionError extends Error {
    constructor(
        public readonly code: XaiGrokSessionErrorCode,
        message: string,
    ) {
        super(message)
        this.name = "XaiGrokSessionError"
    }
}

export interface XaiGrokSessionRegistryOptions {
    repository?: XaiGrokAuthRepository
    strategy: XaiGrokRefreshStrategy
    now?: () => number
}

function toContext(credential: XaiGrokOAuthCredentials): XaiGrokCredentialContext {
    const identity = resolveXaiGrokAccountIdentity(credential)
    return {
        accessToken: credential.access_token,
        expires: credential.expires,
        ...(identity.accountId ? { accountId: identity.accountId } : {}),
        ...(identity.accountType ? { accountType: identity.accountType } : {}),
    }
}

export class XaiGrokSessionRegistry {
    readonly repository: XaiGrokAuthRepository
    private readonly strategy: XaiGrokRefreshStrategy
    private readonly now: () => number
    private readonly refreshes = new Map<string, Promise<XaiGrokCredentialContext | null>>()
    private readonly reauthenticationRequired = new Set<string>()

    constructor(options: XaiGrokSessionRegistryOptions) {
        this.repository = options.repository ?? new XaiGrokAuthRepository()
        this.strategy = options.strategy
        this.now = options.now ?? Date.now
    }

    async getAuthStatus(profileId: string): Promise<XaiGrokProfileAuthStatus> {
        this.requireProfileId(profileId)
        if (this.reauthenticationRequired.has(profileId)) return "reauthentication-required"
        const current = await this.repository.read(profileId)
        if (current.status !== "valid") return current.status
        if (!isXaiGrokCredentialExpired(current.credential, this.now())) return "authenticated"
        return current.credential.refresh_token ? "refreshable-expired" : "reauthentication-required"
    }

    async isAuthenticated(profileId: string): Promise<boolean> {
        const status = await this.getAuthStatus(profileId)
        return status === "authenticated" || status === "refreshable-expired"
    }

    async getCredentialContext(profileId: string): Promise<XaiGrokCredentialContext | null> {
        this.requireProfileId(profileId)
        const current = await this.repository.read(profileId)
        if (current.status !== "valid") return null
        if (isXaiGrokCredentialExpired(current.credential, this.now())) {
            if (!current.credential.refresh_token) {
                this.reauthenticationRequired.add(profileId)
                return null
            }
            return this.refresh(profileId, current.credential)
        }
        this.reauthenticationRequired.delete(profileId)
        return toContext(current.credential)
    }

    async getAccountIdentity(profileId: string): Promise<XaiGrokAccountIdentity | null> {
        this.requireProfileId(profileId)
        const current = await this.repository.read(profileId)
        return current.status === "valid" ? resolveXaiGrokAccountIdentity(current.credential) : null
    }

    async forceRefreshCredentialContext(profileId: string): Promise<XaiGrokCredentialContext | null> {
        this.requireProfileId(profileId)
        const current = await this.repository.read(profileId)
        if (current.status !== "valid") return null
        if (!current.credential.refresh_token) {
            this.reauthenticationRequired.add(profileId)
            return null
        }
        this.reauthenticationRequired.delete(profileId)
        return this.refresh(profileId, current.credential)
    }

    async saveCredential(profileId: string, credential: XaiGrokOAuthCredentials): Promise<void> {
        this.requireProfileId(profileId)
        await this.repository.save(profileId, parseXaiGrokOAuthCredentials(credential))
        this.reauthenticationRequired.delete(profileId)
    }

    async clearCredential(profileId: string): Promise<void> {
        this.requireProfileId(profileId)
        await this.repository.delete(profileId)
        this.reauthenticationRequired.delete(profileId)
    }

    private refresh(profileId: string, sourceCredential: XaiGrokOAuthCredentials): Promise<XaiGrokCredentialContext | null> {
        if (!sourceCredential.refresh_token) {
            this.reauthenticationRequired.add(profileId)
            return Promise.resolve(null)
        }
        const pending = this.refreshes.get(profileId)
        if (pending) return pending
        const refresh = this.performRefresh(profileId, sourceCredential).finally(() => {
            if (this.refreshes.get(profileId) === refresh) this.refreshes.delete(profileId)
        })
        this.refreshes.set(profileId, refresh)
        return refresh
    }

    private async performRefresh(
        profileId: string,
        sourceCredential: XaiGrokOAuthCredentials,
    ): Promise<XaiGrokCredentialContext | null> {
        let refreshed: XaiGrokOAuthCredentials
        try {
            refreshed = parseXaiGrokOAuthCredentials(await this.strategy.refreshCredential(sourceCredential))
        } catch (error) {
            if (error instanceof XaiGrokOAuthTokenError && error.isTerminalAuthFailure()) {
                const deleted = await this.repository.deleteIfMatches(profileId, sourceCredential)
                if (deleted === "deleted") this.reauthenticationRequired.add(profileId)
                return this.readLatestContext(profileId)
            }
            throw new XaiGrokSessionError("REFRESH_FAILED", "The Grok Subscription OAuth credential could not be refreshed.")
        }

        const replaced = await this.repository.replaceIfMatches(profileId, sourceCredential, refreshed)
        if (replaced === "saved") {
            this.reauthenticationRequired.delete(profileId)
            return toContext(refreshed)
        }
        return this.readLatestContext(profileId)
    }

    private async readLatestContext(profileId: string): Promise<XaiGrokCredentialContext | null> {
        const latest = await this.repository.read(profileId)
        if (latest.status !== "valid") return null
        this.reauthenticationRequired.delete(profileId)
        return toContext(latest.credential)
    }

    private requireProfileId(profileId: string): void {
        if (typeof profileId !== "string" || profileId.length === 0) {
            throw new Error("Grok Subscription OAuth requires a non-empty profile ID.")
        }
    }
}

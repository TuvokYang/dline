import { randomBytes } from "node:crypto"
import { parseXaiGrokOAuthCredentials, type XaiGrokOAuthCredentials } from "@/core/storage/secrets/XaiGrokAuthRepository"
import {
    type OAuthAccountPresentation,
    type OAuthAuthorizationInput,
    type OAuthAuthorizationStrategy,
    type OAuthCodeExchangeInput,
    OAuthFlowError,
    type ParsedManualOAuthCode,
} from "@/services/oauth"
import { fetch as proxyFetch } from "@/shared/net"
import { resolveXaiGrokCliVersion, resolveXaiGrokUserAgent } from "./runtime-config"

export const XAI_GROK_OAUTH_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828"
export const XAI_GROK_AUTHORIZATION_ENDPOINT = "https://auth.x.ai/oauth2/authorize"
export const XAI_GROK_TOKEN_ENDPOINT = "https://auth.x.ai/oauth2/token"
export const XAI_GROK_OAUTH_SCOPE = "openid profile email offline_access grok-cli:access api:access"
export const XAI_GROK_CALLBACK_PORT = 56121
export const XAI_GROK_CALLBACK_PORTS: readonly number[] = [XAI_GROK_CALLBACK_PORT, 0]
export const XAI_GROK_CALLBACK_PATH = "/callback"
export const XAI_GROK_CALLBACK_ALLOWED_ORIGINS: readonly string[] = ["https://accounts.x.ai"]
export const XAI_GROK_EXPIRY_SKEW_MS = 60_000

const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 6 * 60 * 60
const DEFAULT_TOKEN_TIMEOUT_MS = 30_000

const NUMERIC_JWT_TIERS: Record<number, string> = {
    0: "free",
    1: "supergrok",
    2: "x_basic",
    3: "x_premium",
    4: "x_premium_plus",
    5: "supergrok_heavy",
    6: "supergrok_lite",
    7: "supergrok_plus",
}

const PLAN_LABELS: Record<string, string> = {
    free: "Free",
    supergrok: "SuperGrok",
    supergrok_heavy: "SuperGrok Heavy",
    supergrok_plus: "SuperGrok Plus",
    supergrok_lite: "SuperGrok Lite",
    supergrok_pro: "SuperGrok Pro",
    x_basic: "X Basic",
    x_premium: "X Premium",
    x_premium_plus: "X Premium+",
}

export interface XaiGrokOAuthConfiguration {
    clientId?: string
    authorizationEndpoint?: string
    tokenEndpoint?: string
    scope?: string
    callbackPort?: number
    callbackPorts?: readonly number[]
    callbackPath?: string
    allowedOrigins?: readonly string[]
    referrer?: string
}

export interface XaiGrokOAuthStrategyOptions {
    configuration?: XaiGrokOAuthConfiguration
    fetchImpl?: typeof proxyFetch
    now?: () => number
    timeoutMs?: number
    env?: NodeJS.ProcessEnv
}

export interface XaiGrokAccountIdentity {
    accountId?: string
    displayName?: string
    email?: string
    accountType?: string
    expiresAtMs?: number
}

interface XaiGrokTokenResponse {
    access_token?: unknown
    refresh_token?: unknown
    id_token?: unknown
    expires_in?: unknown
    scope?: unknown
    token_type?: unknown
}

export class XaiGrokOAuthTokenError extends Error {
    constructor(
        message: string,
        public readonly status: number,
        public readonly errorCode?: string,
        public readonly entitlementDenied = false,
    ) {
        super(message)
        this.name = "XaiGrokOAuthTokenError"
    }

    /** True when the refresh token or subscription grant is permanently unusable and requires re-sign-in. */
    isTerminalAuthFailure(): boolean {
        const code = this.errorCode?.toLowerCase()
        return code === "invalid_grant" || code === "invalid_client" || this.entitlementDenied
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function optionalString(value: unknown): string | undefined {
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}

export function decodeXaiGrokJwtPayload(token: string | undefined): Record<string, unknown> | undefined {
    if (!token) return undefined
    const segments = token.split(".")
    if (segments.length !== 3 || !segments[1]) return undefined
    try {
        const decoded = Buffer.from(segments[1], "base64url").toString("utf8")
        const parsed: unknown = JSON.parse(decoded)
        return isRecord(parsed) ? parsed : undefined
    } catch {
        return undefined
    }
}

export function normalizeXaiGrokPlanTier(raw: string | undefined): string | undefined {
    if (!raw) return undefined
    const cleaned = raw.trim().toLowerCase().replace(/-/g, "_").replace(/\s+/g, "_")
    if (!cleaned) return undefined
    switch (cleaned) {
        case "free":
        case "grok_free":
        case "grokfree":
        case "free_tier":
        case "freetier":
        case "grok_basic":
        case "grokbasic":
            return "free"
        case "supergrok":
        case "grokpro":
            return "supergrok"
        case "supergrok_lite":
        case "supergroklite":
            return "supergrok_lite"
        case "supergrok_heavy":
        case "supergrokheavy":
            return "supergrok_heavy"
        case "supergrok_pro":
        case "supergrokpro":
            return "supergrok_pro"
        case "supergrok_plus":
        case "supergrokplus":
            return "supergrok_plus"
        case "x_basic":
        case "xbasic":
        case "basic":
            return "x_basic"
        case "x_premium":
        case "xpremium":
            return "x_premium"
        case "x_premium_plus":
        case "xpremiumplus":
        case "x_premium+":
            return "x_premium_plus"
        default:
            return cleaned
    }
}

export function formatXaiGrokPlanLabel(raw: string | undefined): string | undefined {
    if (!raw?.trim()) return undefined
    const normalized = normalizeXaiGrokPlanTier(raw)
    if (normalized && PLAN_LABELS[normalized]) return PLAN_LABELS[normalized]
    return raw.trim()
}

export function extractXaiGrokTierFromJwt(token: string | undefined): string | undefined {
    const payload = decodeXaiGrokJwtPayload(token)
    if (!payload || payload.tier === undefined || payload.tier === null) return undefined
    const rawTier = payload.tier
    if (typeof rawTier === "number" && Number.isInteger(rawTier) && rawTier >= 0) {
        return NUMERIC_JWT_TIERS[rawTier] ?? String(rawTier)
    }
    if (typeof rawTier === "string" && rawTier.trim().length > 0) {
        const trimmed = rawTier.trim()
        if (/^\d+$/.test(trimmed)) {
            const numeric = Number(trimmed)
            return NUMERIC_JWT_TIERS[numeric] ?? trimmed
        }
        return normalizeXaiGrokPlanTier(trimmed)
    }
    return undefined
}

function resolveDisplayNameFromClaims(claims: Record<string, unknown> | undefined): string | undefined {
    if (!claims) return undefined
    const direct = optionalString(claims.name)
    if (direct) return direct
    const given = optionalString(claims.given_name) ?? optionalString(claims.first_name)
    const family = optionalString(claims.family_name) ?? optionalString(claims.last_name)
    const full = [given, family].filter(Boolean).join(" ").trim()
    return full || undefined
}

export function resolveXaiGrokAccountIdentity(credential: XaiGrokOAuthCredentials): XaiGrokAccountIdentity {
    const idClaims = decodeXaiGrokJwtPayload(credential.id_token)
    const accessClaims = decodeXaiGrokJwtPayload(credential.access_token)
    const principalId =
        optionalString(accessClaims?.principal_id) ?? optionalString(accessClaims?.principalId) ?? credential.principalId
    const accountId = optionalString(idClaims?.sub) ?? optionalString(accessClaims?.sub) ?? principalId ?? credential.accountId
    const email = optionalString(idClaims?.email) ?? optionalString(accessClaims?.email) ?? credential.email
    const displayName =
        resolveDisplayNameFromClaims(idClaims) ?? resolveDisplayNameFromClaims(accessClaims) ?? credential.displayName
    const accountType = extractXaiGrokTierFromJwt(credential.access_token) ?? credential.accountType

    return {
        ...(accountId ? { accountId } : {}),
        ...(displayName ? { displayName } : {}),
        ...(email ? { email } : {}),
        ...(accountType ? { accountType } : {}),
        expiresAtMs: credential.expires,
    }
}

export function isXaiGrokCredentialExpired(
    credential: Pick<XaiGrokOAuthCredentials, "expires">,
    now: number = Date.now(),
): boolean {
    return credential.expires <= now + XAI_GROK_EXPIRY_SKEW_MS
}

function hasExplicitEntitlementDenial(status: number, bodyText: string): boolean {
    if (status !== 403) return false
    const lower = bodyText.toLowerCase()
    for (const phrase of ["spending limit", "run out of credits", "out of credits", "credits exhausted", "included free usage"]) {
        if (lower.includes(phrase)) return false
    }
    const compact = lower.replace(/[\s\r\n\t]+/g, "")
    for (const field of ["error", "code", "reason"]) {
        for (const value of ["access_denied", "entitlement_denied", "subscription_required", "no_active_subscription"]) {
            if (compact.includes(`"${field}":"${value}"`)) return true
        }
    }
    return (
        lower.includes("entitlement denied") ||
        lower.includes("subscription required") ||
        lower.includes("no active grok subscription")
    )
}

function parseTokenError(status: number, bodyText: string): XaiGrokOAuthTokenError {
    let errorCode: string | undefined
    try {
        const parsed: unknown = JSON.parse(bodyText)
        if (isRecord(parsed)) {
            errorCode = optionalString(parsed.error) ?? optionalString(parsed.code)
        }
    } catch {
        // Non-JSON upstream error body; keep status-only diagnostics without leaking response text.
    }
    const entitlementDenied = hasExplicitEntitlementDenial(status, bodyText)
    const message = errorCode
        ? `xAI OAuth token request failed with status ${status} (${errorCode}).`
        : `xAI OAuth token request failed with status ${status}.`
    return new XaiGrokOAuthTokenError(message, status, errorCode, entitlementDenied)
}

export class XaiGrokOAuthStrategy implements OAuthAuthorizationStrategy<XaiGrokOAuthCredentials> {
    readonly strategyId = "xai-grok"
    readonly providerDisplayName = "Grok Subscription"
    readonly callbackPort: number
    readonly callbackPorts: readonly number[]
    readonly callbackPath: string
    readonly callbackAllowedOrigins: readonly string[]

    private readonly clientId: string
    private readonly authorizationEndpoint: string
    private readonly tokenEndpoint: string
    private readonly scope: string
    private readonly referrer: string
    private readonly fetchImpl: typeof proxyFetch
    private readonly now: () => number
    private readonly timeoutMs: number
    private readonly env: NodeJS.ProcessEnv

    constructor(options: XaiGrokOAuthStrategyOptions = {}) {
        const env = options.env ?? process.env
        this.env = env
        const config = options.configuration
        this.clientId = config?.clientId ?? env.XAI_OAUTH_CLIENT_ID?.trim() ?? XAI_GROK_OAUTH_CLIENT_ID
        this.authorizationEndpoint = config?.authorizationEndpoint ?? XAI_GROK_AUTHORIZATION_ENDPOINT
        this.tokenEndpoint = config?.tokenEndpoint ?? XAI_GROK_TOKEN_ENDPOINT
        this.scope = config?.scope ?? env.XAI_OAUTH_SCOPE?.trim() ?? XAI_GROK_OAUTH_SCOPE
        this.callbackPort = config?.callbackPort ?? XAI_GROK_CALLBACK_PORT
        this.callbackPorts = config?.callbackPorts ?? [this.callbackPort, 0]
        this.callbackPath = config?.callbackPath ?? XAI_GROK_CALLBACK_PATH
        this.callbackAllowedOrigins = config?.allowedOrigins ?? XAI_GROK_CALLBACK_ALLOWED_ORIGINS
        this.referrer = config?.referrer ?? "dline"
        this.fetchImpl = options.fetchImpl ?? proxyFetch
        this.now = options.now ?? Date.now
        this.timeoutMs = options.timeoutMs ?? DEFAULT_TOKEN_TIMEOUT_MS
    }

    buildAuthorizationUrl(input: OAuthAuthorizationInput): URL {
        const url = new URL(this.authorizationEndpoint)
        url.searchParams.set("response_type", "code")
        url.searchParams.set("client_id", this.clientId)
        url.searchParams.set("redirect_uri", input.redirectUri)
        url.searchParams.set("scope", this.scope)
        url.searchParams.set("state", input.state)
        url.searchParams.set("nonce", randomBytes(16).toString("hex"))
        url.searchParams.set("code_challenge", input.codeChallenge)
        url.searchParams.set("code_challenge_method", "S256")
        url.searchParams.set("plan", "generic")
        url.searchParams.set("referrer", this.referrer)
        return url
    }

    /**
     * Accept a query string (`?code=...&state=...`) or bare authorization code when the user
     * pastes from a browser that could not reach the local loopback callback.
     */
    parseManualCode(pastedValue: string): ParsedManualOAuthCode {
        const trimmed = pastedValue.trim()
        if (!trimmed) {
            throw new OAuthFlowError("MANUAL_CODE_INVALID", "Paste the callback URL or the authorization code.")
        }
        const queryIndex = trimmed.indexOf("?")
        const rawQuery = queryIndex >= 0 ? trimmed.slice(queryIndex + 1) : trimmed
        const hashInQuery = rawQuery.indexOf("#")
        const queryCandidate = hashInQuery >= 0 ? rawQuery.slice(0, hashInQuery) : rawQuery
        if (queryCandidate.includes("=")) {
            const params = new URLSearchParams(queryCandidate)
            const code = params.get("code")?.trim()
            if (code) {
                const state = params.get("state")?.trim()
                return { code, ...(state ? { state } : {}) }
            }
        }
        if (/\s/.test(trimmed)) {
            throw new OAuthFlowError("MANUAL_CODE_INVALID", "Paste the full callback URL or the authorization code.")
        }
        const hashIndex = trimmed.indexOf("#")
        if (hashIndex >= 0) {
            const code = trimmed.slice(0, hashIndex).trim()
            const state = trimmed.slice(hashIndex + 1).trim()
            if (!code) {
                throw new OAuthFlowError("MANUAL_CODE_INVALID", "Paste the full callback URL or the authorization code.")
            }
            return { code, ...(state ? { state } : {}) }
        }
        return { code: trimmed }
    }

    async exchangeAuthorizationCode(input: OAuthCodeExchangeInput): Promise<XaiGrokOAuthCredentials> {
        const body = new URLSearchParams({
            grant_type: "authorization_code",
            client_id: this.clientId,
            code: input.code,
            redirect_uri: input.redirectUri,
            code_verifier: input.codeVerifier,
        })
        const tokenResponse = await this.requestToken(body)
        return this.toCredentials(tokenResponse)
    }

    async refreshCredential(credential: XaiGrokOAuthCredentials): Promise<XaiGrokOAuthCredentials> {
        if (!credential.refresh_token) {
            throw new XaiGrokOAuthTokenError("Grok Subscription credential has no refresh token.", 400, "invalid_grant")
        }
        const clientId = credential.clientId ?? this.clientId
        const body = new URLSearchParams({
            grant_type: "refresh_token",
            client_id: clientId,
            refresh_token: credential.refresh_token,
        })
        if (credential.principalType) body.set("principal_type", credential.principalType)
        if (credential.principalId) body.set("principal_id", credential.principalId)

        const tokenResponse = await this.requestToken(body)
        return this.toCredentials(tokenResponse, credential, clientId)
    }

    describeAccount(credential: XaiGrokOAuthCredentials): OAuthAccountPresentation {
        const identity = resolveXaiGrokAccountIdentity(credential)
        const accountName = identity.displayName ?? identity.email ?? identity.accountId
        const accountDetail = identity.displayName && identity.email ? identity.email : undefined
        const planName = formatXaiGrokPlanLabel(identity.accountType)
        return {
            providerName: this.providerDisplayName,
            ...(accountName ? { accountName } : {}),
            ...(accountDetail ? { accountDetail } : {}),
            ...(planName ? { planName } : {}),
        }
    }

    private async requestToken(body: URLSearchParams): Promise<XaiGrokTokenResponse> {
        const cliVersion = resolveXaiGrokCliVersion(this.env)
        const response = await this.fetchImpl(this.tokenEndpoint, {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                Accept: "application/json",
                "User-Agent": resolveXaiGrokUserAgent(cliVersion, this.env),
                "x-grok-client-version": cliVersion,
            },
            body: body.toString(),
            signal: AbortSignal.timeout(this.timeoutMs),
        })
        const text = await response.text()
        if (!response.ok) {
            throw parseTokenError(response.status, text)
        }
        let parsed: unknown
        try {
            parsed = JSON.parse(text)
        } catch {
            throw new XaiGrokOAuthTokenError("xAI OAuth token response was not valid JSON.", response.status)
        }
        if (!isRecord(parsed) || typeof parsed.access_token !== "string" || parsed.access_token.length === 0) {
            throw new XaiGrokOAuthTokenError("xAI OAuth token response did not include an access_token.", response.status)
        }
        return parsed as XaiGrokTokenResponse
    }

    private toCredentials(
        response: XaiGrokTokenResponse,
        previous?: XaiGrokOAuthCredentials,
        clientId: string = this.clientId,
    ): XaiGrokOAuthCredentials {
        const accessToken = response.access_token as string
        const refreshToken = optionalString(response.refresh_token) ?? previous?.refresh_token
        const idToken = optionalString(response.id_token) ?? previous?.id_token
        const rawExpiresIn = typeof response.expires_in === "number" ? response.expires_in : Number(response.expires_in)
        const expiresInSeconds =
            Number.isFinite(rawExpiresIn) && rawExpiresIn > 0 ? rawExpiresIn : DEFAULT_ACCESS_TOKEN_TTL_SECONDS
        const expires = Math.trunc(this.now() + expiresInSeconds * 1_000)

        const idClaims = decodeXaiGrokJwtPayload(idToken)
        const accessClaims = decodeXaiGrokJwtPayload(accessToken)
        const principalType =
            optionalString(accessClaims?.principal_type) ?? optionalString(accessClaims?.principalType) ?? previous?.principalType
        const principalId =
            optionalString(accessClaims?.principal_id) ?? optionalString(accessClaims?.principalId) ?? previous?.principalId
        const accountId = optionalString(idClaims?.sub) ?? optionalString(accessClaims?.sub) ?? principalId ?? previous?.accountId
        const email = optionalString(idClaims?.email) ?? optionalString(accessClaims?.email) ?? previous?.email
        const displayName =
            resolveDisplayNameFromClaims(idClaims) ?? resolveDisplayNameFromClaims(accessClaims) ?? previous?.displayName
        const teamId = optionalString(accessClaims?.team_id) ?? optionalString(idClaims?.team_id) ?? previous?.teamId
        const accountType = extractXaiGrokTierFromJwt(accessToken) ?? previous?.accountType
        const scopes = optionalString(response.scope) ?? previous?.scopes

        return parseXaiGrokOAuthCredentials({
            type: "xai-grok-oauth",
            access_token: accessToken,
            ...(refreshToken ? { refresh_token: refreshToken } : {}),
            ...(idToken ? { id_token: idToken } : {}),
            expires,
            clientId,
            ...(scopes ? { scopes } : {}),
            ...(accountId ? { accountId } : {}),
            ...(displayName ? { displayName } : {}),
            ...(email ? { email } : {}),
            ...(accountType ? { accountType } : {}),
            ...(teamId ? { teamId } : {}),
            ...(principalType ? { principalType } : {}),
            ...(principalId ? { principalId } : {}),
        })
    }
}

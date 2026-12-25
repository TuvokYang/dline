import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { XaiGrokAuthRepository, type XaiGrokOAuthCredentials } from "@core/storage/secrets"
import { FileOAuthFlowLease, LocalOAuthCallbackServer } from "@services/oauth"
import { mockFetchForTesting } from "@shared/net"
import { afterEach, describe, expect, it, vi } from "vitest"
import { XaiGrokOAuthManager } from "../oauth"
import {
    buildXaiGrokProxyHeaders,
    formatXaiGrokCliUserAgent,
    resolveXaiGrokCliVersion,
    resolveXaiGrokUserAgent,
    XAI_GROK_CLI_VERSION_FLOOR,
} from "../runtime-config"
import { XaiGrokSessionRegistry } from "../session"
import {
    decodeXaiGrokJwtPayload,
    extractXaiGrokTierFromJwt,
    formatXaiGrokPlanLabel,
    XaiGrokOAuthStrategy,
    XaiGrokOAuthTokenError,
} from "../strategy"
import { mergeXaiGrokUsageSnapshot, parseXaiGrokBillingPayload, toXaiGrokAccountUsage, XaiGrokUsageClient } from "../usage"

function encodeJwt(payload: Record<string, unknown>): string {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
    return `${header}.${body}.sig`
}

function makeCredential(overrides: Partial<XaiGrokOAuthCredentials> = {}): XaiGrokOAuthCredentials {
    return {
        type: "xai-grok",
        access_token: encodeJwt({
            sub: "user-42",
            email: "ada@example.com",
            name: "Ada Lovelace",
            tier: 5,
        }),
        refresh_token: "refresh-token-1",
        expires: Date.now() + 3_600_000,
        accountId: "user-42",
        ...overrides,
    }
}

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dline-xai-grok-"))
    tempDirs.push(dir)
    return dir
}

afterEach(async () => {
    vi.restoreAllMocks()
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!
        await fs.rm(dir, { recursive: true, force: true })
    }
})

describe("xAI Grok runtime config", () => {
    it("enforces the CLI version floor and supports Dline default vs CLI User-Agent opt-in", () => {
        expect(resolveXaiGrokCliVersion({})).toBe(XAI_GROK_CLI_VERSION_FLOOR)
        expect(resolveXaiGrokCliVersion({ XAI_GROK_CLI_VERSION: "1.0.99" })).toBe(XAI_GROK_CLI_VERSION_FLOOR)
        expect(resolveXaiGrokCliVersion({ XAI_GROK_CLI_VERSION: "1.2.0" })).toBe("1.2.0")

        const defaultUa = resolveXaiGrokUserAgent("1.0.116", {})
        expect(defaultUa).toMatch(/^Dline\//)

        const cliUa = resolveXaiGrokUserAgent("1.0.116", { XAI_GROK_USER_AGENT: "cli" })
        expect(cliUa).toBe(formatXaiGrokCliUserAgent("1.0.116"))
        expect(cliUa).toContain("grok-pager/1.0.116 grok-shell/1.0.116")

        expect(resolveXaiGrokUserAgent("1.0.116", { XAI_GROK_USER_AGENT: "CustomAgent/1.0" })).toBe("CustomAgent/1.0")

        const headers = buildXaiGrokProxyHeaders({
            accessToken: "tok-123",
            userId: "user-42",
            cliVersion: "1.0.116",
            userAgent: defaultUa,
        })
        expect(headers).toMatchObject({
            "User-Agent": defaultUa,
            "X-XAI-Token-Auth": "xai-grok-cli",
            "x-grok-client-version": "1.0.116",
            "x-grok-client-identifier": "grok-pager",
            "x-grok-client-mode": "interactive",
            "x-authenticateresponse": "authenticate-response",
            Authorization: "Bearer tok-123",
            "x-userid": "user-42",
        })
    })
})

describe("XaiGrokOAuthStrategy & LocalOAuthCallbackServer CORS", () => {
    it("builds PKCE S256 authorize URL and parses full URL, query string, or bare code", () => {
        const strategy = new XaiGrokOAuthStrategy()
        const url = new URL(
            strategy.buildAuthorizationUrl({
                redirectUri: "http://localhost:56121/callback",
                state: "state-abc",
                codeChallenge: "challenge-xyz",
            }),
        )

        expect(url.origin + url.pathname).toBe("https://auth.x.ai/oauth2/authorize")
        expect(url.searchParams.get("response_type")).toBe("code")
        expect(url.searchParams.get("code_challenge_method")).toBe("S256")
        expect(url.searchParams.get("code_challenge")).toBe("challenge-xyz")
        expect(url.searchParams.get("state")).toBe("state-abc")
        expect(url.searchParams.get("plan")).toBe("generic")
        expect(url.searchParams.get("referrer")).toBe("dline")
        expect(url.searchParams.get("nonce")).toBeTruthy()
        expect(url.searchParams.get("scope")).toContain("grok-cli:access")

        expect(strategy.parseManualCode?.("http://localhost:56121/callback?code=abc123&state=state-abc")).toEqual({
            code: "abc123",
            state: "state-abc",
        })
        expect(strategy.parseManualCode?.("?code=abc123&state=state-abc")).toEqual({
            code: "abc123",
            state: "state-abc",
        })
        expect(strategy.parseManualCode?.("bare-code-only")).toEqual({
            code: "bare-code-only",
        })
        expect(strategy.parseManualCode?.("?code=abc123&state=state-abc#_=_")).toEqual({
            code: "abc123",
            state: "state-abc",
        })
        expect(strategy.parseManualCode?.("abc123#state-abc")).toEqual({
            code: "abc123",
            state: "state-abc",
        })
    })

    it("decodes JWT claims and maps numeric/string subscription tiers to labels", () => {
        const supergrokJwt = encodeJwt({ sub: "sub-1", email: "user@x.ai", tier: 1 })
        const heavyJwt = encodeJwt({ sub: "sub-2", email: "heavy@x.ai", tier: 5 })
        expect(decodeXaiGrokJwtPayload(heavyJwt)).toMatchObject({ sub: "sub-2", email: "heavy@x.ai", tier: 5 })
        expect(extractXaiGrokTierFromJwt(supergrokJwt)).toBe("supergrok")
        expect(extractXaiGrokTierFromJwt(heavyJwt)).toBe("supergrok_heavy")
        expect(formatXaiGrokPlanLabel("supergrok")).toBe("SuperGrok")
        expect(formatXaiGrokPlanLabel("supergrok_heavy")).toBe("SuperGrok Heavy")
    })

    it("answers CORS and Private Network Access preflight only for allowed origins", async () => {
        const session = await LocalOAuthCallbackServer.listen({
            port: 0,
            callbackPath: "/callback",
            allowedOrigins: ["https://accounts.x.ai"],
            onCallback: async () => undefined,
        })
        try {
            const allowedPreflight = await fetch(session.redirectUri, {
                method: "OPTIONS",
                headers: { Origin: "https://accounts.x.ai" },
            })
            expect(allowedPreflight.status).toBe(204)
            expect(allowedPreflight.headers.get("access-control-allow-origin")).toBe("https://accounts.x.ai")
            expect(allowedPreflight.headers.get("access-control-allow-private-network")).toBe("true")

            const untrustedPreflight = await fetch(session.redirectUri, {
                method: "OPTIONS",
                headers: { Origin: "https://evil.example" },
            })
            expect(untrustedPreflight.status).toBe(204)
            expect(untrustedPreflight.headers.get("access-control-allow-origin")).toBeNull()
        } finally {
            await session.close()
        }
    })
})

describe("XaiGrokSessionRegistry & XaiGrokOAuthManager", () => {
    it("deduplicates concurrent refreshes, preserves unknown JSON fields, and transitions permanent failures", async () => {
        const root = await createTempDir()
        const repository = new XaiGrokAuthRepository({ secretsDir: root })
        const expired = makeCredential({ expires: Date.now() - 10_000 })
        await fs.writeFile(
            repository.filePath("prof-1"),
            JSON.stringify({ ...expired, custom_upstream_field: "keep-me" }),
            "utf8",
        )

        const refreshedToken = encodeJwt({ sub: "user-42", email: "ada@example.com", tier: 5 })
        const refreshCredential = vi.fn(async () => {
            await new Promise((resolve) => setTimeout(resolve, 25))
            return makeCredential({
                access_token: refreshedToken,
                refresh_token: "refresh-token-2",
                expires: Date.now() + 7_200_000,
            })
        })
        const strategy = new XaiGrokOAuthStrategy()
        vi.spyOn(strategy, "refreshCredential").mockImplementation(refreshCredential)

        const registry = new XaiGrokSessionRegistry({ repository, strategy })
        const [first, second] = await Promise.all([
            registry.getCredentialContext("prof-1"),
            registry.getCredentialContext("prof-1"),
        ])

        expect(refreshCredential).toHaveBeenCalledTimes(1)
        expect(first?.accessToken).toBe(refreshedToken)
        expect(second?.accessToken).toBe(refreshedToken)
        expect(first?.accountType).toBe("supergrok_heavy")

        const saved = await repository.read("prof-1")
        expect(saved.status).toBe("valid")
        const rawSaved = JSON.parse(await fs.readFile(repository.filePath("prof-1"), "utf8")) as Record<string, unknown>
        expect(rawSaved.custom_upstream_field).toBe("keep-me")

        // Permanent refresh failure transitions to reauthentication-required and notifies subscribers.
        const permanentStrategy = new XaiGrokOAuthStrategy()
        vi.spyOn(permanentStrategy, "refreshCredential").mockRejectedValue(
            new XaiGrokOAuthTokenError("invalid_grant", 400, "invalid_grant"),
        )
        const manager = new XaiGrokOAuthManager({
            repository,
            strategy: permanentStrategy,
            lease: new FileOAuthFlowLease(path.join(root, "local-oauth-flow.json")),
        })
        const events: Array<{ profileId: string; reason: string }> = []
        manager.subscribeToRuntimeMutations((event) => {
            events.push({ profileId: event.profileId, reason: event.reason })
        })

        const context = await manager.forceRefreshCredentialContext("prof-1")
        expect(context).toBeNull()
        expect(await manager.getAuthStatus("prof-1")).toBe("reauthentication-required")
        expect(events).toEqual([{ profileId: "prof-1", reason: "reauthentication-required" }])

        // Garbage collection removes only orphaned profiles.
        await repository.save("prof-orphan", makeCredential({ accountId: "user-1" }))
        await repository.save("prof-2", makeCredential({ accountId: "user-99" }))
        const gc = await repository.collectGarbage([{ id: "prof-2", provider: "xai-grok" }])
        expect(gc.deletedFileNames).toHaveLength(1)
        expect((await repository.read("prof-orphan")).status).toBe("missing")
        expect((await repository.read("prof-2")).status).toBe("valid")
        await manager.dispose()
    })

    it("completes manual paste promptly even with an open idle loopback TCP socket, supports retry after bad paste, and handles post-loopback paste idempotently", async () => {
        const root = await createTempDir()
        const repository = new XaiGrokAuthRepository({ secretsDir: root })
        const strategy = new XaiGrokOAuthStrategy({
            configuration: { callbackPorts: [0] },
        })
        const exchangedCodes: string[] = []
        vi.spyOn(strategy, "exchangeAuthorizationCode").mockImplementation(async ({ code }) => {
            exchangedCodes.push(code)
            if (code === "bad-code") {
                throw new Error("invalid_grant")
            }
            return makeCredential({ accountId: "user-paste" })
        })

        const manager = new XaiGrokOAuthManager({
            repository,
            strategy,
            lease: new FileOAuthFlowLease(path.join(root, "local-oauth-flow.json")),
            openExternal: async () => undefined,
        })

        try {
            // 1. Mistyped paste fails token exchange without tearing down the active flow;
            //    a subsequent valid paste succeeds immediately even with a lingering TCP socket.
            const startedPaste = await manager.startAuthorizationFlow("prof-paste")
            const callbackUrl = new URL(startedPaste.redirectUri)
            const lingeringSocket = net.createConnection({
                host: "127.0.0.1",
                port: Number(callbackUrl.port),
            })
            await new Promise<void>((resolve, reject) => {
                lingeringSocket.once("connect", () => resolve())
                lingeringSocket.once("error", reject)
            })

            try {
                await expect(
                    manager.completeFromPastedValue({
                        profileId: "prof-paste",
                        flowId: startedPaste.flowId,
                        pastedValue: "bad-code",
                    }),
                ).rejects.toThrow()
                expect(manager.getActiveAuthorizationFlow("prof-paste")?.flowId).toBe(startedPaste.flowId)

                const startedCloseAt = Date.now()
                await manager.completeFromPastedValue({
                    profileId: "prof-paste",
                    flowId: startedPaste.flowId,
                    pastedValue: "good-code",
                })
                expect(Date.now() - startedCloseAt).toBeLessThan(2_000)
                expect(exchangedCodes).toEqual(["bad-code", "good-code"])
                expect(await manager.isAuthenticated("prof-paste")).toBe(true)
            } finally {
                lingeringSocket.destroy()
            }

            // 2. Loopback completion delivers the full 200 HTML page, and a racing manual paste
            //    for the same flowId resolves idempotently instead of throwing FLOW_NOT_FOUND.
            const startedLoopback = await manager.startAuthorizationFlow("prof-loopback")
            const authUrl = new URL(startedLoopback.authorizationUrl)
            const state = authUrl.searchParams.get("state")!
            const loopbackResponse = await fetch(`${startedLoopback.redirectUri}?code=loopback-code&state=${state}`)
            expect(loopbackResponse.status).toBe(200)
            expect(await loopbackResponse.text()).toContain("Authorization successful")
            await startedLoopback.result

            await expect(
                manager.completeFromPastedValue({
                    profileId: "prof-loopback",
                    flowId: startedLoopback.flowId,
                    pastedValue: "loopback-code",
                }),
            ).resolves.toBeUndefined()
            expect(await manager.isAuthenticated("prof-loopback")).toBe(true)
        } finally {
            await manager.dispose()
        }
    })

    it("refreshes the OAuth timeout when reopening the browser and preserves the extended window if browser launch fails", async () => {
        const root = await createTempDir()
        const repository = new XaiGrokAuthRepository({ secretsDir: root })
        const strategy = new XaiGrokOAuthStrategy({
            configuration: { callbackPorts: [0] },
        })
        vi.spyOn(strategy, "exchangeAuthorizationCode").mockResolvedValue(makeCredential({ accountId: "user-reopen" }))

        const openedUrls: string[] = []
        let failNextOpen = false
        const manager = new XaiGrokOAuthManager({
            repository,
            strategy,
            lease: new FileOAuthFlowLease(path.join(root, "local-oauth-flow.json")),
            timeoutMs: 200,
            openExternal: async (url) => {
                openedUrls.push(url)
                if (failNextOpen) throw new Error("browser launch failed")
            },
        })

        try {
            const started = await manager.startAuthorizationFlow("prof-reopen")
            await new Promise((resolve) => setTimeout(resolve, 110))

            const reopened = await manager.reopenAuthorizationFlow("prof-reopen", started.flowId)
            expect(reopened.browserOpenStatus).toBe("opened")
            expect(reopened.expiresAtMs).toBeGreaterThan(started.expiresAtMs)
            expect(manager.getActiveAuthorizationFlow("prof-reopen")?.expiresAtMs).toBe(reopened.expiresAtMs)
            expect(openedUrls).toEqual([started.authorizationUrl, started.authorizationUrl])

            // Wait past the original 200ms deadline (~230ms total) while still within the refreshed window.
            await new Promise((resolve) => setTimeout(resolve, 120))
            expect(manager.getActiveAuthorizationFlow("prof-reopen")?.flowId).toBe(started.flowId)

            // Reopening again when openExternal throws still refreshes expiresAtMs and reports failed open status.
            failNextOpen = true
            const failedReopen = await manager.reopenAuthorizationFlow("prof-reopen", started.flowId)
            expect(failedReopen.browserOpenStatus).toBe("failed")
            expect(failedReopen.expiresAtMs).toBeGreaterThan(reopened.expiresAtMs)

            await manager.completeFromPastedValue({
                profileId: "prof-reopen",
                flowId: started.flowId,
                pastedValue: "reopen-code",
            })
            expect(await manager.isAuthenticated("prof-reopen")).toBe(true)
        } finally {
            await manager.dispose()
        }
    })
})

describe("XaiGrokUsageClient", () => {
    it("merges weekly credits, monthly cents, prepaid USD balance, and settings plan with 401 refresh retry", async () => {
        let token = "expired-access"
        const forceRefresh = vi.fn(async () => {
            token = "fresh-access"
            return {
                accessToken: token,
                accountId: "user-42",
                accountType: "SuperGrok",
                expires: Date.now() + 3_600_000,
            }
        })
        const client = new XaiGrokUsageClient({
            credentialProvider: {
                getCredentialContext: async () => ({
                    accessToken: token,
                    accountId: "user-42",
                    accountType: "SuperGrok",
                    expires: Date.now() + 3_600_000,
                }),
                forceRefreshCredentialContext: forceRefresh,
            },
        })

        const seenHeaders: Array<{ url: string; auth: string | null; tokenAuth: string | null; cliVer: string | null }> = []
        const snapshot = await mockFetchForTesting(
            async (input: RequestInfo | URL, init?: RequestInit) => {
                const url = String(input)
                const headers = new Headers(init?.headers)
                seenHeaders.push({
                    url,
                    auth: headers.get("authorization"),
                    tokenAuth: headers.get("x-xai-token-auth"),
                    cliVer: headers.get("x-grok-client-version"),
                })
                if (headers.get("authorization") === "Bearer expired-access") {
                    return new Response("unauthorized", { status: 401 })
                }
                if (url.includes("format=credits")) {
                    return Response.json({
                        config: {
                            creditUsagePercent: 35,
                            currentPeriod: { type: "PERIOD_TYPE_WEEKLY", end: "2026-12-31T00:00:00Z" },
                            prepaidBalance: { val: 12.5 },
                        },
                    })
                }
                if (url.endsWith("/billing")) {
                    return Response.json({
                        config: {
                            monthlyLimit: { val: 15000 },
                            used: { val: 3000 },
                            billingPeriodEnd: "2027-01-01T00:00:00Z",
                        },
                    })
                }
                return Response.json({ subscription_tier_display: "SuperGrok Heavy" })
            },
            () => client.getUsage("prof-usage"),
        )

        expect(forceRefresh).toHaveBeenCalled()
        expect(
            seenHeaders.some((entry) => entry.tokenAuth === "xai-grok-cli" && entry.cliVer === XAI_GROK_CLI_VERSION_FLOOR),
        ).toBe(true)
        expect(snapshot).toMatchObject({
            planType: "SuperGrok Heavy",
            prepaidBalanceUsd: 12.5,
            allowed: true,
            limitReached: false,
        })
        expect(snapshot?.windows).toEqual([
            expect.objectContaining({ type: "weekly", label: "7 day", usedPercent: 35, resetAt: "2026-12-31T00:00:00.000Z" }),
            expect.objectContaining({ type: "monthly", label: "Monthly", usedPercent: 20, resetAt: "2027-01-01T00:00:00.000Z" }),
        ])

        const accountUsage = toXaiGrokAccountUsage(snapshot)
        expect(accountUsage).toMatchObject({
            currency: "USD",
            remainingBalance: 12.5,
            planType: "SuperGrok Heavy",
            isAvailable: true,
        })
        expect(accountUsage?.quotas).toHaveLength(2)
    })

    it("infers SuperGrok / SuperGrok Heavy plan from monthlyLimit cents when settings is absent", () => {
        const monthly = parseXaiGrokBillingPayload({
            config: { monthlyLimit: { val: 150_000 }, used: {}, billingPeriodEnd: "2027-01-01T00:00:00Z" },
        })
        const merged = mergeXaiGrokUsageSnapshot({ monthly })
        expect(merged?.planType).toBe("SuperGrok Heavy")
        expect(merged?.windows[0]).toMatchObject({ type: "monthly", usedPercent: 0 })
    })
})

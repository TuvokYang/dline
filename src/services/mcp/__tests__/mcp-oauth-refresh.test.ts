import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { auth } from "@modelcontextprotocol/sdk/client/auth.js"
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getMcpOAuthServer, resetMcpOAuthStore, updateMcpOAuthServer } from "@/core/storage/secrets/McpOAuthStore"
import { getServerAuthHash } from "@/utils/mcpAuth"
import { classifyMcpConnectionError } from "../connection-error"
import { McpOAuthManager } from "../McpOAuthManager"
import { FileMcpOAuthRefreshLease, McpOAuthRefreshError } from "../McpOAuthRefreshLease"

const CALLBACK_ORIGIN = "http://127.0.0.1:62123"

vi.mock("@/hosts/host-provider", () => ({
    HostProvider: {
        get: () => ({
            getCallbackUrl: async (callbackPath: string) => `${CALLBACK_ORIGIN}${callbackPath}`,
        }),
    },
}))

vi.mock("@/utils/env", () => ({ openExternal: vi.fn(async () => {}) }))

vi.mock("@/core/storage/disk", () => ({
    getDlineDataDir: () => path.join(process.env.DLINE_DIR ?? "", "data"),
}))

vi.mock("@core/storage/secrets", async () => {
    const store = await import("@/core/storage/secrets/McpOAuthStore")
    return {
        getMcpOAuthServer: store.getMcpOAuthServer,
        updateMcpOAuthServer: store.updateMcpOAuthServer,
        deleteMcpOAuthServer: store.deleteMcpOAuthServer,
    }
})

type TokenEndpointMode = "rotate" | "server_error" | "invalid_grant"

interface AuthServer {
    readonly url: string
    readonly receivedRefreshTokens: string[]
    setMode(mode: TokenEndpointMode): void
    close(): Promise<void>
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
}

function readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = []
        req.on("data", (chunk: Buffer) => chunks.push(chunk))
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
        req.on("error", reject)
    })
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Minimal OAuth authorization server accepting rotating refresh tokens. */
async function startAuthServer(initialRefreshToken = "rt1", tokenDelayMs = 0): Promise<AuthServer> {
    let base = ""
    let mode: TokenEndpointMode = "rotate"
    let validRefreshToken = initialRefreshToken
    let tokenCounter = 1
    const receivedRefreshTokens: string[] = []

    const server = createServer(async (req, res) => {
        const requestUrl = new URL(req.url ?? "/", "http://127.0.0.1")
        if (req.method === "GET" && requestUrl.pathname === "/.well-known/oauth-protected-resource") {
            sendJson(res, 200, { resource: base, authorization_servers: [base] })
            return
        }
        if (req.method === "GET" && requestUrl.pathname === "/.well-known/oauth-authorization-server") {
            sendJson(res, 200, {
                issuer: base,
                authorization_endpoint: `${base}/authorize`,
                token_endpoint: `${base}/token`,
                response_types_supported: ["code"],
                grant_types_supported: ["authorization_code", "refresh_token"],
                code_challenge_methods_supported: ["S256"],
                token_endpoint_auth_methods_supported: ["none"],
            })
            return
        }
        if (req.method === "POST" && requestUrl.pathname === "/token") {
            const body = new URLSearchParams(await readBody(req))
            const refreshToken = body.get("refresh_token") ?? ""
            receivedRefreshTokens.push(refreshToken)
            if (tokenDelayMs > 0) await delay(tokenDelayMs)
            if (mode === "server_error") {
                sendJson(res, 500, { error: "server_error" })
                return
            }
            if (mode === "invalid_grant" || refreshToken !== validRefreshToken) {
                sendJson(res, 400, { error: "invalid_grant" })
                return
            }
            tokenCounter += 1
            validRefreshToken = `rt${tokenCounter}`
            sendJson(res, 200, {
                access_token: `at${tokenCounter}`,
                token_type: "Bearer",
                expires_in: 3600,
                refresh_token: validRefreshToken,
            })
            return
        }
        res.writeHead(404).end()
    })

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    return {
        url: base,
        receivedRefreshTokens,
        setMode: (nextMode) => {
            mode = nextMode
        },
        close: async () => {
            server.closeAllConnections?.()
            await new Promise<void>((resolve) => server.close(() => resolve()))
        },
    }
}

interface RefreshFixture {
    readonly server: AuthServer
    readonly serverName: string
    readonly serverHash: string
    readonly providers: OAuthClientProviderLike[]
    readonly managers: McpOAuthManager[]
}

type OAuthClientProviderLike = Awaited<ReturnType<McpOAuthManager["getOrCreateProvider"]>>

async function seedExpiredTokens(server: AuthServer, provider: OAuthClientProviderLike): Promise<RefreshFixture> {
    const serverName = "oauth-server"
    const serverHash = getServerAuthHash(serverName, server.url)
    const redirectUrl = String(provider.redirectUrl)
    await updateMcpOAuthServer(serverHash, () => ({
        client_info: {
            client_id: "client-1",
            redirect_uris: [redirectUrl],
            token_endpoint_auth_method: "none",
        },
        redirect_url_at_registration: redirectUrl,
        tokens: {
            access_token: "at1",
            token_type: "Bearer",
            refresh_token: "rt1",
            expires_in: 1,
        },
        tokens_saved_at: Date.now() - 60_000,
    }))
    return {
        server,
        serverName,
        serverHash,
        providers: [provider],
        managers: [],
    }
}

function refreshLeasePath(serverHash: string): string {
    return path.join(process.env.DLINE_DIR ?? "", "data", "oauth", "mcp", `${serverHash}.refresh.lck`)
}

describe("FileMcpOAuthRefreshLease", () => {
    let root: string

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), "dline-refresh-lease-"))
    })

    afterEach(async () => {
        await rm(root, { recursive: true, force: true })
    })

    it("waits for the current owner to release before acquiring", async () => {
        const leasePath = path.join(root, "server.refresh.lck")
        const lease = new FileMcpOAuthRefreshLease(leasePath, { ttlMs: 5_000, waitMs: 2_000, pollMs: 10 })

        const first = await lease.acquire()
        let secondAcquired = false
        const secondAttempt = lease.acquire().then((handle) => {
            secondAcquired = true
            return handle
        })
        await delay(40)
        expect(secondAcquired).toBe(false)

        await first.release()
        const second = await secondAttempt
        expect(secondAcquired).toBe(true)
        await second.release()
        await expect(access(leasePath)).rejects.toThrow()
    })

    it("fails with a retryable timeout while another owner keeps the lease", async () => {
        const leasePath = path.join(root, "server.refresh.lck")
        const holder = await new FileMcpOAuthRefreshLease(leasePath, { ttlMs: 5_000, waitMs: 1_000 }).acquire()
        const waiter = new FileMcpOAuthRefreshLease(leasePath, { ttlMs: 5_000, waitMs: 80, pollMs: 10 })

        const error = await waiter.acquire().catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(McpOAuthRefreshError)
        expect((error as McpOAuthRefreshError).reason).toBe("lease_timeout")
        await holder.release()
    })

    it("reclaims a lease left by a dead process", async () => {
        const leasePath = path.join(root, "server.refresh.lck")
        await writeFile(leasePath, JSON.stringify({ leaseId: "dead", pid: -1, createdAt: Date.now() }), "utf8")
        const lease = new FileMcpOAuthRefreshLease(leasePath, { ttlMs: 5_000, waitMs: 500, pollMs: 10 })

        const handle = await lease.acquire()
        const stored = JSON.parse(await readFile(leasePath, "utf8")) as { leaseId: string }
        expect(stored.leaseId).not.toBe("dead")
        await handle.release()
    })

    it("reclaims an expired lease from a live process", async () => {
        const leasePath = path.join(root, "server.refresh.lck")
        await writeFile(
            leasePath,
            JSON.stringify({ leaseId: "expired", pid: process.pid, createdAt: Date.now() - 1_000 }),
            "utf8",
        )
        const lease = new FileMcpOAuthRefreshLease(leasePath, { ttlMs: 50, waitMs: 500, pollMs: 10 })

        const handle = await lease.acquire()
        const stored = JSON.parse(await readFile(leasePath, "utf8")) as { leaseId: string }
        expect(stored.leaseId).not.toBe("expired")
        await handle.release()
    })

    it("does not remove a lease another owner wrote", async () => {
        const leasePath = path.join(root, "server.refresh.lck")
        const lease = new FileMcpOAuthRefreshLease(leasePath)
        const handle = await lease.acquire()
        await writeFile(leasePath, JSON.stringify({ leaseId: "other", pid: process.pid, createdAt: Date.now() }), "utf8")

        await handle.release()
        const stored = JSON.parse(await readFile(leasePath, "utf8")) as { leaseId: string }
        expect(stored.leaseId).toBe("other")
    })
})

describe("McpOAuthManager refresh coordination", () => {
    let root: string
    let server: AuthServer | undefined

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), "dline-mcp-oauth-"))
        vi.stubEnv("DLINE_DIR", root)
        resetMcpOAuthStore()
    })

    afterEach(async () => {
        resetMcpOAuthStore()
        await server?.close()
        server = undefined
        vi.unstubAllEnvs()
        await rm(root, { recursive: true, force: true })
    })

    async function createProvider(serverUrl: string): Promise<OAuthClientProviderLike> {
        const manager = new McpOAuthManager(async () => {}, { openExternal: async () => {} })
        return manager.getOrCreateProvider("oauth-server", serverUrl)
    }

    it("serializes concurrent refreshes from two windows without losing the rotated token", async () => {
        server = await startAuthServer("rt1", 80)
        const windowA = await createProvider(server.url)
        const windowB = await createProvider(server.url)
        const fixture = await seedExpiredTokens(server, windowA)
        const serverHash = fixture.serverHash

        const results = await Promise.all([auth(windowA, { serverUrl: server.url }), auth(windowB, { serverUrl: server.url })])

        expect(results).toEqual(["AUTHORIZED", "AUTHORIZED"])
        expect(server.receivedRefreshTokens).toEqual(["rt1", "rt2"])
        const saved = getMcpOAuthServer(serverHash)
        expect(saved?.tokens).toMatchObject({ access_token: "at3", refresh_token: "rt3" })
        expect(saved?.pending_auth_url).toBeUndefined()
        expect(saved?.reauthorization_required).toBeUndefined()
        await expect(access(refreshLeasePath(serverHash))).rejects.toThrow()
    })

    it("serializes concurrent refreshes on one shared provider", async () => {
        server = await startAuthServer("rt1", 80)
        const provider = await createProvider(server.url)
        const fixture = await seedExpiredTokens(server, provider)

        const results = await Promise.all([auth(provider, { serverUrl: server.url }), auth(provider, { serverUrl: server.url })])

        expect(results).toEqual(["AUTHORIZED", "AUTHORIZED"])
        expect(server.receivedRefreshTokens).toEqual(["rt1", "rt2"])
        const saved = getMcpOAuthServer(fixture.serverHash)
        expect(saved?.tokens).toMatchObject({ access_token: "at3", refresh_token: "rt3" })
        expect(saved?.reauthorization_required).toBeUndefined()
        expect(saved?.pending_auth_url).toBeUndefined()
    })

    it("keeps saved tokens on a transient refresh failure and lets a later retry succeed", async () => {
        server = await startAuthServer("rt1")
        server.setMode("server_error")
        const provider = await createProvider(server.url)
        const fixture = await seedExpiredTokens(server, provider)

        const error = await auth(provider, { serverUrl: server.url }).catch((caught: unknown) => caught)

        expect(error).toBeInstanceOf(McpOAuthRefreshError)
        expect((error as McpOAuthRefreshError).reason).toBe("transient_refresh_failure")
        expect(classifyMcpConnectionError(error).kind).toBe("server_unavailable")
        const failedState = getMcpOAuthServer(fixture.serverHash)
        expect(failedState?.tokens).toMatchObject({ access_token: "at1", refresh_token: "rt1" })
        expect(failedState?.pending_auth_url).toBeUndefined()
        expect(failedState?.reauthorization_required).toBeUndefined()
        await expect(access(refreshLeasePath(fixture.serverHash))).rejects.toThrow()

        server.setMode("rotate")
        expect(await auth(provider, { serverUrl: server.url })).toBe("AUTHORIZED")
        const recovered = getMcpOAuthServer(fixture.serverHash)
        expect(recovered?.tokens).toMatchObject({ access_token: "at2", refresh_token: "rt2" })
        expect(recovered?.reauthorization_required).toBeUndefined()
    })

    it("still requests authorization when the refresh token is invalid", async () => {
        server = await startAuthServer("rt1")
        server.setMode("invalid_grant")
        const provider = await createProvider(server.url)
        const fixture = await seedExpiredTokens(server, provider)

        const result = await auth(provider, { serverUrl: server.url })

        expect(result).toBe("REDIRECT")
        const saved = getMcpOAuthServer(fixture.serverHash)
        expect(saved?.tokens).toBeUndefined()
        expect(saved?.reauthorization_required).toBe(true)
        expect(saved?.pending_auth_url).toBeTruthy()
        await expect(access(refreshLeasePath(fixture.serverHash))).rejects.toThrow()
    })

    it("does not delete a newer rotation when a stale provider invalidates tokens", async () => {
        server = await startAuthServer("rt1")
        const rotating = await createProvider(server.url)
        const stale = await createProvider(server.url)
        const fixture = await seedExpiredTokens(server, rotating)
        await stale.tokens()

        expect(await auth(rotating, { serverUrl: server.url })).toBe("AUTHORIZED")
        await stale.invalidateCredentials?.("tokens")

        const saved = getMcpOAuthServer(fixture.serverHash)
        expect(saved?.tokens).toMatchObject({ access_token: "at2", refresh_token: "rt2" })
        expect(saved?.reauthorization_required).toBeUndefined()
    })
})

describe("McpOAuthStore concurrent updates", () => {
    let root: string

    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), "dline-mcp-oauth-store-"))
        vi.stubEnv("DLINE_DIR", root)
        resetMcpOAuthStore()
    })

    afterEach(async () => {
        resetMcpOAuthStore()
        vi.unstubAllEnvs()
        await rm(root, { recursive: true, force: true })
    })

    it("serializes concurrent updates so both changes survive and the lock is released", async () => {
        const serverHash = "server-hash"
        await updateMcpOAuthServer(serverHash, () => ({ pending_auth_url: "https://auth.example/authorize" }))

        await Promise.all([
            updateMcpOAuthServer(serverHash, (current) => ({ ...current, tokens: { access_token: "at" } })),
            updateMcpOAuthServer(serverHash, (current) => ({ ...current, oauth_state: "state-1" })),
        ])

        const saved = getMcpOAuthServer(serverHash)
        expect(saved?.pending_auth_url).toBe("https://auth.example/authorize")
        expect(saved?.tokens).toEqual({ access_token: "at" })
        expect(saved?.oauth_state).toBe("state-1")
        await expect(access(path.join(root, "data", "secrets", "mcp_oauth.json.lck"))).rejects.toThrow()
    })
})

describe("classifyMcpConnectionError", () => {
    it("treats the post-authentication 401 circuit as transient, not an authorization failure", () => {
        const circuit = new StreamableHTTPError(401, "Server returned 401 after successful authentication")
        expect(classifyMcpConnectionError(circuit).kind).toBe("other")

        const ordinary = new StreamableHTTPError(401, "Error POSTing to endpoint: Unauthorized")
        expect(classifyMcpConnectionError(ordinary).kind).toBe("authorization_required")
    })

    it("keeps a transient refresh failure out of the authorization state", () => {
        const transient = new McpOAuthRefreshError("refresh temporarily unavailable", "transient_refresh_failure")
        expect(classifyMcpConnectionError(transient).kind).toBe("server_unavailable")
    })
})

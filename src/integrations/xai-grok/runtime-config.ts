import { dlineUserAgent } from "@/services/EnvUtils"

/**
 * Known-good Grok CLI client version floor verified against https://x.ai/cli/stable (2026-12-25).
 * cli-chat-proxy.grok.com rejects outdated or missing client versions with HTTP 426.
 */
export const XAI_GROK_CLI_VERSION_FLOOR = "1.0.116"
export const XAI_GROK_CLI_TOKEN_AUTH = "xai-grok-cli"
export const XAI_GROK_CLI_CLIENT_IDENTIFIER = "grok-pager"
export const XAI_GROK_CLI_CLIENT_MODE = "interactive"

export const XAI_GROK_PRODUCTION_RUNTIME_CONFIG = {
    apiBaseUrl: "https://cli-chat-proxy.grok.com/v1",
    billingWeeklyUrl: "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
    billingMonthlyUrl: "https://cli-chat-proxy.grok.com/v1/billing",
    settingsUrl: "https://cli-chat-proxy.grok.com/v1/settings",
} as const

export interface XaiGrokRuntimeConfig {
    readonly apiBaseUrl: string
    readonly billingWeeklyUrl: string
    readonly billingMonthlyUrl: string
    readonly settingsUrl: string
    readonly cliVersion: string
    readonly userAgent: string
    readonly e2eOAuth?: {
        readonly authorizationEndpoint: string
        readonly tokenEndpoint: string
        readonly callbackPorts?: readonly number[]
        readonly timeoutMs?: number
    }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"])
const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/

function parseSemver(value: string): readonly [number, number, number] | undefined {
    const match = SEMVER_PATTERN.exec(value.trim())
    if (!match) return undefined
    return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function isAtLeastSemver(candidate: string, minimum: string): boolean {
    const left = parseSemver(candidate)
    const right = parseSemver(minimum)
    if (!left || !right) return false
    for (let i = 0; i < 3; i++) {
        if (left[i] !== right[i]) return left[i] > right[i]
    }
    return true
}

/**
 * Resolve the Grok CLI protocol version advertised to cli-chat-proxy.
 * Honors `XAI_GROK_CLI_VERSION` when it is a valid semver at or above the floor.
 */
export function resolveXaiGrokCliVersion(env: NodeJS.ProcessEnv = process.env): string {
    const override = env.XAI_GROK_CLI_VERSION?.trim()
    if (override && isAtLeastSemver(override, XAI_GROK_CLI_VERSION_FLOOR)) {
        return override
    }
    return XAI_GROK_CLI_VERSION_FLOOR
}

/** Format the upstream Grok CLI User-Agent string (matching sub2api / grok-build) for optional opt-in. */
export function formatXaiGrokCliUserAgent(version: string = XAI_GROK_CLI_VERSION_FLOOR): string {
    const platform = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : process.platform
    const archMap: Record<string, string> = { x64: "x86_64", arm64: "aarch64", ia32: "x86" }
    const arch = archMap[process.arch] ?? process.arch
    return `${XAI_GROK_CLI_CLIENT_IDENTIFIER}/${version} grok-shell/${version} (${platform}; ${arch})`
}

/**
 * Resolve the User-Agent sent to Grok subscription endpoints.
 *
 * Defaults to Dline's own `Dline/<version>` agent; setting `XAI_GROK_USER_AGENT=cli`
 * switches to the Grok CLI UA format, or any other non-empty value is sent verbatim.
 */
export function resolveXaiGrokUserAgent(
    cliVersion: string = XAI_GROK_CLI_VERSION_FLOOR,
    env: NodeJS.ProcessEnv = process.env,
): string {
    const override = env.XAI_GROK_USER_AGENT?.trim()
    if (!override) return dlineUserAgent()
    if (override.toLowerCase() === "cli") return formatXaiGrokCliUserAgent(cliVersion)
    return override
}

export interface XaiGrokProxyHeaderInput {
    readonly accessToken?: string
    readonly userId?: string
    readonly cliVersion?: string
    readonly userAgent?: string
    readonly env?: NodeJS.ProcessEnv
}

/** Build the required cli-chat-proxy identity headers alongside Bearer authentication. */
export function buildXaiGrokProxyHeaders(input: XaiGrokProxyHeaderInput = {}): Record<string, string> {
    const env = input.env ?? process.env
    const cliVersion = input.cliVersion ?? resolveXaiGrokCliVersion(env)
    const userAgent = input.userAgent ?? resolveXaiGrokUserAgent(cliVersion, env)
    const headers: Record<string, string> = {
        "User-Agent": userAgent,
        "X-XAI-Token-Auth": XAI_GROK_CLI_TOKEN_AUTH,
        "x-grok-client-version": cliVersion,
        "x-grok-client-identifier": XAI_GROK_CLI_CLIENT_IDENTIFIER,
        "x-grok-client-mode": XAI_GROK_CLI_CLIENT_MODE,
        "x-authenticateresponse": "authenticate-response",
    }
    if (input.accessToken) {
        headers.Authorization = `Bearer ${input.accessToken}`
    }
    if (input.userId) {
        headers["x-userid"] = input.userId
    }
    return headers
}

function loopbackHttpUrl(name: string, value: string): URL {
    let parsed: URL
    try {
        parsed = new URL(value)
    } catch {
        throw new Error(`${name} must be a loopback HTTP URL.`)
    }
    if (parsed.protocol !== "http:" || !LOOPBACK_HOSTS.has(parsed.hostname) || parsed.username || parsed.password) {
        throw new Error(`${name} must be a loopback HTTP URL.`)
    }
    parsed.hash = ""
    return parsed
}

function normalizedUrl(url: URL): string {
    return url.toString().replace(/\/$/, "")
}

function appendPath(base: URL, segment: string): string {
    const url = new URL(base)
    url.pathname = `${url.pathname.replace(/\/$/, "")}/${segment}`
    url.search = ""
    return normalizedUrl(url)
}

function positiveInteger(name: string, value: string | undefined): number | undefined {
    if (value === undefined) return undefined
    if (!/^\d+$/.test(value)) throw new Error(`${name} must be a positive integer.`)
    const parsed = Number(value)
    if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer.`)
    return parsed
}

function callbackPorts(value: string | undefined): readonly number[] | undefined {
    if (value === undefined) return undefined
    const ports = value.split(",").map((port) => {
        const trimmed = port.trim()
        if (!/^\d+$/.test(trimmed)) throw new Error("DLINE_E2E_XAI_GROK_CALLBACK_PORTS must contain TCP ports.")
        const parsed = Number(trimmed)
        if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65_535) {
            throw new Error("DLINE_E2E_XAI_GROK_CALLBACK_PORTS must contain TCP ports.")
        }
        return parsed
    })
    if (ports.length === 0) throw new Error("DLINE_E2E_XAI_GROK_CALLBACK_PORTS must contain TCP ports.")
    return ports
}

export function resolveXaiGrokRuntimeConfig(env: NodeJS.ProcessEnv = process.env): XaiGrokRuntimeConfig {
    const cliVersion = resolveXaiGrokCliVersion(env)
    const userAgent = resolveXaiGrokUserAgent(cliVersion, env)
    if (env.E2E_TEST !== "true") {
        return {
            ...XAI_GROK_PRODUCTION_RUNTIME_CONFIG,
            cliVersion,
            userAgent,
        }
    }

    const apiBaseUrl = env.DLINE_E2E_XAI_GROK_API_BASE_URL
        ? normalizedUrl(loopbackHttpUrl("DLINE_E2E_XAI_GROK_API_BASE_URL", env.DLINE_E2E_XAI_GROK_API_BASE_URL))
        : XAI_GROK_PRODUCTION_RUNTIME_CONFIG.apiBaseUrl
    const billingWeeklyUrl = env.DLINE_E2E_XAI_GROK_API_BASE_URL
        ? `${apiBaseUrl}/billing?format=credits`
        : XAI_GROK_PRODUCTION_RUNTIME_CONFIG.billingWeeklyUrl
    const billingMonthlyUrl = env.DLINE_E2E_XAI_GROK_API_BASE_URL
        ? `${apiBaseUrl}/billing`
        : XAI_GROK_PRODUCTION_RUNTIME_CONFIG.billingMonthlyUrl
    const settingsUrl = env.DLINE_E2E_XAI_GROK_API_BASE_URL
        ? `${apiBaseUrl}/settings`
        : XAI_GROK_PRODUCTION_RUNTIME_CONFIG.settingsUrl
    const oauthBase = env.DLINE_E2E_XAI_GROK_OAUTH_BASE_URL

    return {
        apiBaseUrl,
        billingWeeklyUrl,
        billingMonthlyUrl,
        settingsUrl,
        cliVersion,
        userAgent,
        ...(oauthBase
            ? {
                  e2eOAuth: {
                      authorizationEndpoint: appendPath(
                          loopbackHttpUrl("DLINE_E2E_XAI_GROK_OAUTH_BASE_URL", oauthBase),
                          "authorize",
                      ),
                      tokenEndpoint: appendPath(loopbackHttpUrl("DLINE_E2E_XAI_GROK_OAUTH_BASE_URL", oauthBase), "token"),
                      callbackPorts: callbackPorts(env.DLINE_E2E_XAI_GROK_CALLBACK_PORTS),
                      timeoutMs: positiveInteger("DLINE_E2E_XAI_GROK_OAUTH_TIMEOUT_MS", env.DLINE_E2E_XAI_GROK_OAUTH_TIMEOUT_MS),
                  },
              }
            : {}),
    }
}

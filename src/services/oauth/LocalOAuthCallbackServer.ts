import http from "node:http"
import { renderAuthResultPage } from "./authResultPage"
import { type LocalOAuthCallbackPages, type OAuthAccountPresentation, OAuthFlowError } from "./types"

export interface LocalOAuthCallbackServerOptions {
    /** Loopback address the server binds to. */
    host?: string
    /**
     * Host published in {@link LocalOAuthCallbackServer.redirectUri}.
     *
     * Defaults to the bind host. Providers whose redirect allow-list registers `localhost`
     * require this because `redirect_uri` is matched as an exact string, not resolved.
     */
    redirectHost?: string
    port: number
    callbackPath: string
    /**
     * Handle the callback and optionally describe the authorized account.
     *
     * Returning a presentation is optional so a strategy without account
     * projection still produces a complete success page.
     */
    onCallback: (callbackUri: string) => Promise<OAuthAccountPresentation | void>
    /** Pages served after the callback; defaults to the profile sign-in pages. */
    pages?: LocalOAuthCallbackPages
    /** Browser origins permitted to call the loopback callback via CORS / Private Network Access. */
    allowedOrigins?: readonly string[]
}

function renderSuccessPage(account: OAuthAccountPresentation | undefined): string {
    return renderAuthResultPage({
        status: "success",
        title: "Authorization successful",
        description: "Dline received the authorization result and saved it for this profile.",
        hint: "Close this window and return to your editor.",
        ...(account ? { account } : {}),
    })
}

const FAILURE_HTML = renderAuthResultPage({
    status: "failure",
    title: "Authorization failed",
    description:
        'Dline could not complete the authorization automatically. Copy this page\'s full address from the browser address bar and paste it into the "Full callback URL" field in Dline to finish signing in.',
    hint: "If that does not work either, close this window and start the sign-in again.",
})
const CALLBACK_RESPONSE_HEADERS = {
    "Cache-Control": "no-store",
    Connection: "close",
    "Content-Type": "text/html; charset=utf-8",
} as const

/** Upper bound for waiting on an in-flight callback response before forcibly tearing down sockets. */
const CLOSE_FORCE_TIMEOUT_MS = 1_000

interface CallbackServerState {
    activeRequests: number
    closing: boolean
    closePromise?: Promise<void>
    onDrained?: () => void
}

function buildCorsHeaders(
    requestOrigin: string | undefined,
    allowedOrigins: readonly string[] | undefined,
): Record<string, string> {
    if (!requestOrigin || !allowedOrigins?.includes(requestOrigin)) return {}
    return {
        "Access-Control-Allow-Origin": requestOrigin,
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Private-Network": "true",
        Vary: "Origin",
    }
}

export class LocalOAuthCallbackServer {
    private constructor(
        private readonly server: http.Server,
        private readonly state: CallbackServerState,
        readonly redirectUri: string,
    ) {}

    static async listen(options: LocalOAuthCallbackServerOptions): Promise<LocalOAuthCallbackServer> {
        const host = options.host ?? "127.0.0.1"
        const redirectHost = options.redirectHost ?? host
        let baseUrl = `http://${host}:${options.port}`
        const state: CallbackServerState = { activeRequests: 0, closing: false }
        const server = http.createServer(async (request, response) => {
            state.activeRequests += 1
            let released = false
            const release = () => {
                if (released) return
                released = true
                state.activeRequests = Math.max(0, state.activeRequests - 1)
                if (state.closing && state.activeRequests === 0) {
                    state.onDrained?.()
                }
            }
            // Wait for socket close rather than response finish so Connection: close
            // flushes the result HTML before closeAllConnections tears down sockets.
            response.once("close", release)

            const callback = new URL(request.url ?? "/", baseUrl)
            const corsHeaders = buildCorsHeaders(request.headers.origin, options.allowedOrigins)
            if (callback.pathname !== options.callbackPath) {
                response.writeHead(404, { ...CALLBACK_RESPONSE_HEADERS, "Content-Type": "text/plain; charset=utf-8" })
                response.end("Not Found")
                return
            }
            if (request.method === "OPTIONS") {
                response.writeHead(204, {
                    "Cache-Control": "no-store",
                    Connection: "close",
                    ...corsHeaders,
                })
                response.end()
                return
            }
            try {
                const account = await options.onCallback(callback.toString())
                response.writeHead(200, { ...CALLBACK_RESPONSE_HEADERS, ...corsHeaders })
                response.end(options.pages?.success ?? renderSuccessPage(account ?? undefined))
            } catch (error) {
                const status = error instanceof OAuthFlowError && error.code === "TOKEN_EXCHANGE_FAILED" ? 500 : 400
                response.writeHead(status, { ...CALLBACK_RESPONSE_HEADERS, ...corsHeaders })
                response.end(options.pages?.failure ?? FAILURE_HTML)
            }
        })

        await new Promise<void>((resolve, reject) => {
            server.once("error", (error: NodeJS.ErrnoException) => {
                if (error.code === "EADDRINUSE") {
                    reject(new OAuthFlowError("CALLBACK_PORT_IN_USE", "The OAuth callback port is already in use."))
                    return
                }
                reject(
                    new OAuthFlowError("CALLBACK_SERVER_FAILED", "The OAuth callback server could not start.", false, {
                        cause: error,
                    }),
                )
            })
            server.listen(options.port, host, () => resolve())
        })
        const address = server.address()
        if (!address || typeof address === "string") {
            server.close()
            throw new OAuthFlowError("CALLBACK_SERVER_FAILED", "The OAuth callback server did not expose a TCP address.")
        }
        baseUrl = `http://${host}:${address.port}`
        const redirectBaseUrl = `http://${redirectHost}:${address.port}`
        return new LocalOAuthCallbackServer(server, state, new URL(options.callbackPath, redirectBaseUrl).toString())
    }

    async close(): Promise<void> {
        if (this.state.closePromise) return this.state.closePromise
        if (!this.server.listening) return
        this.state.closing = true
        this.state.closePromise = new Promise<void>((resolve, reject) => {
            const tearDownSockets = () => {
                this.server.closeIdleConnections?.()
                this.server.closeAllConnections?.()
            }
            let forceTimer: ReturnType<typeof setTimeout> | undefined
            this.state.onDrained = tearDownSockets
            this.server.close((error) => {
                if (forceTimer) clearTimeout(forceTimer)
                this.state.onDrained = undefined
                if (error) {
                    reject(error)
                } else {
                    resolve()
                }
            })
            // Drop idle keep-alive sockets immediately; if no callback response is
            // in flight, also drop half-open browser preconnect/PNA sockets so
            // manual paste completion never stalls waiting on browser socket timeouts.
            this.server.closeIdleConnections?.()
            if (this.state.activeRequests === 0) {
                this.server.closeAllConnections?.()
            } else {
                forceTimer = setTimeout(tearDownSockets, CLOSE_FORCE_TIMEOUT_MS)
                forceTimer.unref?.()
            }
        })
        await this.state.closePromise
    }
}

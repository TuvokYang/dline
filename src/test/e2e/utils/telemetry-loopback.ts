import { createServer, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

export interface TelemetryRequest {
    path: string
    at: number
    body: Record<string, unknown>
    requestId: string | undefined
    acknowledged: boolean
    closedAt?: number
}

/** Two collectors owned only by this test: local OTLP fails, remote Logs waits. */
export async function startTelemetryLoopback() {
    let localFailures = 0
    let logsHeld = true
    const requests: TelemetryRequest[] = []
    const held = new Map<ServerResponse, TelemetryRequest>()
    const local = createServer((request, response) => {
        request.resume()
        request.once("end", () => {
            localFailures += 1
            response.writeHead(503, { "content-type": "text/plain" })
            response.end("E2E local exporter unavailable")
        })
    })
    // The production local exporter deliberately uses this fixed loopback port.
    // A busy port is an infrastructure failure; never touch the existing listener.
    await listen(local, 4318)
    const remote = createServer((request, response) => {
        const chunks: Buffer[] = []
        request.on("data", (chunk: Buffer) => chunks.push(chunk))
        request.once("end", () => {
            let body: Record<string, unknown>
            try {
                body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
            } catch {
                response.writeHead(400)
                response.end()
                return
            }
            const entry: TelemetryRequest = {
                path: request.url ?? "",
                at: Date.now(),
                body,
                requestId: request.headers["x-dline-request-id"] as string | undefined,
                acknowledged: false,
            }
            requests.push(entry)
            response.once("close", () => {
                entry.closedAt = Date.now()
                held.delete(response)
            })
            if (entry.path === "/auth/device/grant") {
                respond(response, {
                    ok: true,
                    request_id: body.request_id,
                    access_token: (body.requested_profile === "usage" ? "u" : "p").repeat(43),
                    device_id: "dev_0123456789abcdef0123456789abcdef",
                    profile: body.requested_profile,
                    scopes: [body.requested_profile],
                    expires_at: Date.now() + 86_400_000,
                    usage_contract: {
                        schema_version: 5,
                        contract_version: 1,
                        max_body_bytes: 65_536,
                        max_buckets: 8,
                        max_facts: 32,
                        max_tool_rows: 384,
                        max_write_rows: 486,
                        event_window_ms: 600_000,
                        duration_bucket_threshold_ms: 60_000,
                        default_interval_ms: 1_000,
                        new_batch_jitter_max_ms: 0,
                        max_request_replay_age_ms: 604_800_000,
                    },
                })
            } else if (["/usage", "/v1/logs", "/v1/metrics", "/v1/traces"].includes(entry.path)) {
                if (entry.path === "/v1/logs" && logsHeld) held.set(response, entry)
                else acknowledge(response, entry)
            } else {
                response.writeHead(404, { "content-type": "application/json" })
                response.end(JSON.stringify({ ok: false, error: { code: "e2e_unsupported_route" } }))
            }
        })
    })
    try {
        await listen(remote, 0)
    } catch (error) {
        await close(local)
        throw error
    }
    return {
        endpoint: `http://127.0.0.1:${(remote.address() as AddressInfo).port}`,
        requests,
        localFailures: () => localFailures,
        releaseLogs() {
            logsHeld = false
            for (const [response, entry] of held) if (!response.destroyed) acknowledge(response, entry)
            held.clear()
        },
        async close() {
            await Promise.all([close(remote), close(local)])
        },
    }
}

function acknowledge(response: ServerResponse, entry: TelemetryRequest): void {
    entry.acknowledged = true
    respond(response, { ok: true, disposition: "accepted", next_eligible_at: Date.now() + 1_000 })
}

function respond(response: ServerResponse, body: object): void {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify(body))
}

function listen(server: Server, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
        const failed = (error: Error) => reject(error)
        server.once("error", failed)
        server.listen(port, "127.0.0.1", () => {
            server.off("error", failed)
            resolve()
        })
    })
}

function close(server: Server): Promise<void> {
    return new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
        server.closeAllConnections()
    })
}

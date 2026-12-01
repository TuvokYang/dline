import { mkdir, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { e2e } from "@e2e/utils/helpers"
import { requestTaskHistoryControl } from "@e2e/utils/task-history-control-client"
import { expect } from "@playwright/test"

const REPLAY_MARKER = "E2E_ORGANIZATION_REPLAY_REJECTED"
const PRIVATE_MARKER = "E2E_RUNTIME_MUST_NOT_REACH_ORGANIZATION"

function journalRecord(channel: "usage" | "runtime", marker: string): object {
    return {
        resourceLogs: [
            {
                resource: { attributes: [{ key: "dline.channel", value: { stringValue: channel } }] },
                scopeLogs: [{ logRecords: [{ body: { stringValue: marker } }] }],
            },
        ],
    }
}

function channelsIn(value: unknown): string[] {
    if (Array.isArray(value)) return value.flatMap(channelsIn)
    if (!value || typeof value !== "object") return []
    const record = value as Record<string, unknown>
    if (record.key === "dline.channel" || record.key === "telemetry_channel") {
        const channel = (record.value as { stringValue?: unknown } | undefined)?.stringValue
        return typeof channel === "string" ? [channel] : []
    }
    return Object.values(record).flatMap(channelsIn)
}

/** Real Extension Host transport integration; auth/config discovery is a separate boundary. */
e2e(
    "Organization live SDK export survives real journal HTTP replay failures",
    async ({ dlineDir, openVSCode, workspaceDir, userDataDir }, testInfo) => {
        e2e.setTimeout(60_000)
        const controlDirectory = path.join(userDataDir, "task-history-control")
        let app: Awaited<ReturnType<typeof openVSCode>> | undefined
        let transportStarted = false
        const deliveries: Array<{ at: number; status: number; body: unknown }> = []
        const collector = createServer((request, response) => {
            const chunks: Buffer[] = []
            request.on("data", (chunk: Buffer) => chunks.push(chunk))
            request.once("end", () => {
                const raw = Buffer.concat(chunks).toString("utf8")
                let body: unknown
                try {
                    body = JSON.parse(raw)
                } catch {
                    response.writeHead(400).end()
                    return
                }
                const status = raw.includes(REPLAY_MARKER) ? 503 : 200
                deliveries.push({ at: Date.now(), status, body })
                response.writeHead(status, { "content-type": "application/json" })
                response.end(status === 200 ? "{}" : '{"error":"E2E replay unavailable"}')
            })
        })
        try {
            await new Promise<void>((resolve, reject) => {
                collector.once("error", reject)
                collector.listen(0, "127.0.0.1", resolve)
            })
            const endpoint = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`
            const directory = path.join(dlineDir, "organization-transport")
            const replayDirectory = path.join(directory, "replay")
            await mkdir(replayDirectory, { recursive: true })
            await writeFile(
                path.join(replayDirectory, "usage-e2e-replay.jsonl"),
                [
                    JSON.stringify(journalRecord("usage", REPLAY_MARKER)),
                    JSON.stringify(journalRecord("runtime", PRIVATE_MARKER)),
                    "",
                ].join("\n"),
                "utf8",
            )
            app = await openVSCode(workspaceDir, { DLINE_E2E_TASK_HISTORY_CONTROL_DIR: controlDirectory })
            const started = await requestTaskHistoryControl(controlDirectory, {
                action: "organization-start",
                directory,
                endpoint,
            })
            expect(started.success, started.error).toBe(true)
            transportStarted = true
            const rejected = () => deliveries.filter((entry) => entry.status === 503)
            const live = (marker: string) =>
                deliveries.filter((entry) => entry.status === 200 && JSON.stringify(entry.body).includes(marker))
            await expect.poll(() => rejected().length, { timeout: 10_000 }).toBeGreaterThan(0)
            const first = await requestTaskHistoryControl(controlDirectory, {
                action: "organization-capture",
                marker: "E2E_ORG_LIVE_ONE",
            })
            expect(first.success, first.error).toBe(true)
            await expect.poll(() => live("E2E_ORG_LIVE_ONE").length, { timeout: 5_000 }).toBeGreaterThan(0)
            await expect.poll(() => rejected().length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2)
            const second = await requestTaskHistoryControl(controlDirectory, {
                action: "organization-capture",
                marker: "E2E_ORG_LIVE_TWO",
                privateMarker: PRIVATE_MARKER,
            })
            expect(second.success, second.error).toBe(true)
            await expect.poll(() => live("E2E_ORG_LIVE_TWO").length, { timeout: 5_000 }).toBeGreaterThan(0)
            const stopped = await requestTaskHistoryControl(controlDirectory, { action: "organization-stop" })
            expect(stopped.success, stopped.error).toBe(true)
            transportStarted = false
            const usage = [...live("E2E_ORG_LIVE_ONE"), ...live("E2E_ORG_LIVE_TWO")]
            expect(usage.every((entry) => channelsIn(entry.body).includes("usage"))).toBe(true)
            expect(usage.every((entry) => channelsIn(entry.body).every((channel) => channel === "usage"))).toBe(true)
            expect(deliveries.some((entry) => JSON.stringify(entry.body).includes(PRIVATE_MARKER))).toBe(false)
        } finally {
            try {
                if (transportStarted) await requestTaskHistoryControl(controlDirectory, { action: "organization-stop" })
                const reportPath = testInfo.outputPath("organization-telemetry-deliveries.json")
                await writeFile(reportPath, `${JSON.stringify(deliveries, null, 2)}\n`, "utf8")
                await testInfo.attach("organization-telemetry-deliveries", { path: reportPath, contentType: "application/json" })
            } finally {
                await app?.close()
                await new Promise<void>((resolve, reject) => {
                    collector.close((error) => (error ? reject(error) : resolve()))
                    collector.closeAllConnections()
                })
            }
        }
    },
)

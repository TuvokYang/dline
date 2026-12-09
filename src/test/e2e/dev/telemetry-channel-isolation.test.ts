import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { startTelemetryLoopback } from "@e2e/utils/telemetry-loopback"
import { expect } from "@playwright/test"

/** Uses a real VS Code host, its timers/outboxes and HTTP transports, not injected workers. */
e2e(
    "Remote telemetry keeps sending sibling channels while local OTLP fails and remote Logs waits",
    async ({ helper, openVSCode, server, workspaceDir }, testInfo) => {
        e2e.setTimeout(270_000)
        const collector = await startTelemetryLoopback()
        let app: Awaited<ReturnType<typeof openVSCode>> | undefined
        try {
            server.resetOpenAiMock()
            server.enqueueOpenAiResponses(
                { type: "error", status: 400, message: "E2E_TELEMETRY_PROVIDER_REJECTION" },
                {
                    type: "tool",
                    id: "call_isolated_telemetry_done",
                    name: "attempt_completion",
                    arguments: { result: "E2E_TELEMETRY_ISOLATION_DONE" },
                    delayMs: 61_000,
                    usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 },
                },
            )
            app = await openVSCode(workspaceDir, { DLINE_OTEL_ENDPOINT: collector.endpoint })
            const page = await app.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            const sidebar = await helper.getSidebar(page)
            await E2ETestHelper.dismissWhatsNewModal(sidebar)
            await helper.signin(sidebar)
            await sidebar.getByTestId("chat-input").fill("Run the isolated telemetry diagnostic.")
            await sidebar.getByTestId("send-button").click()
            await expect(sidebar.getByTestId("error-retry-box")).toBeVisible({ timeout: 30_000 })
            await expect.poll(() => server.getRequestCount("openai-compatible-chat"), { timeout: 20_000 }).toBe(2)
            await expect.poll(collector.localFailures, { timeout: 30_000 }).toBeGreaterThan(0)
            await expect
                .poll(() => collector.requests.filter((entry) => entry.path === "/v1/logs").length, { timeout: 45_000 })
                .toBeGreaterThan(0)
            const firstLog = collector.requests.find((entry) => entry.path === "/v1/logs")
            if (!firstLog) throw new Error("Expected a Logs request after the delivery poll")
            expect(firstLog.acknowledged).toBe(false)
            // The failing baseline waits for the Logs transport's 15 s deadline before Traces.
            await expect
                .poll(() => collector.requests.filter((entry) => entry.path === "/v1/traces" && entry.acknowledged).length, {
                    timeout: 8_000,
                })
                .toBeGreaterThan(0)
            const firstTrace = collector.requests.find((entry) => entry.path === "/v1/traces")
            if (!firstTrace) throw new Error("Expected a Traces request after the delivery poll")
            expect(firstTrace.at - firstLog.at).toBeLessThan(8_000)
            await expect(sidebar.getByText("E2E_TELEMETRY_ISOLATION_DONE", { exact: false }).last()).toBeVisible({
                timeout: 90_000,
            })
            await expect
                .poll(() => collector.requests.filter((entry) => entry.path === "/v1/metrics" && entry.acknowledged).length, {
                    timeout: 90_000,
                })
                .toBeGreaterThan(0)
            await expect
                .poll(() => collector.requests.filter((entry) => entry.path === "/usage" && entry.acknowledged).length, {
                    timeout: 150_000,
                })
                .toBeGreaterThan(0)
            const usage = collector.requests.filter((entry) => entry.path === "/usage")
            expect(usage.every((entry) => entry.body.schema_version === 5 && typeof entry.requestId === "string")).toBe(true)
            expect(collector.requests.filter((entry) => entry.path === "/v1/logs").every((entry) => !entry.acknowledged)).toBe(
                true,
            )
            // Once the collector recovers, the actual queued Logs record can still drain.
            collector.releaseLogs()
            await expect
                .poll(() => collector.requests.filter((entry) => entry.path === "/v1/logs" && entry.acknowledged).length, {
                    timeout: 45_000,
                })
                .toBeGreaterThan(0)
        } finally {
            collector.releaseLogs()
            await testInfo.attach("telemetry-http-deliveries", {
                body: Buffer.from(
                    JSON.stringify({ localFailures: collector.localFailures(), requests: collector.requests }, null, 2),
                ),
                contentType: "application/json",
            })
            await app?.close()
            await collector.close()
        }
    },
)

import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer, type IncomingMessage } from "node:http"
import path from "node:path"
import { expectComposerPlaceholder } from "@e2e/utils/composer"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { expect, type Frame } from "@playwright/test"

const SERVER_NAME = "e2e-oauth-mcp"
const TOOL_NAME = "e2e_oauth_echo"
const TOOL_RESULT = "E2E_OAUTH_MCP_TOOL_OK"
const HEALTHY_DONE = "E2E_OAUTH_HEALTHY_DONE"
const AUTH_FAILED_DONE = "E2E_OAUTH_AUTH_FAILED_DONE"
const TARGET = "openai-compatible-chat"

type ServerMode = "healthy" | "require-auth"

const mcpSettingsPath = (docsDir: string) => path.join(docsDir, "settings", "mcp_settings.json")

async function readJsonBody(req: IncomingMessage): Promise<Record<string, any> | undefined> {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer))
    }
    const text = Buffer.concat(chunks).toString("utf8")
    if (!text.trim()) return undefined
    try {
        const parsed = JSON.parse(text)
        return Array.isArray(parsed) ? parsed[0] : parsed
    } catch {
        return undefined
    }
}

/** Minimal Streamable HTTP MCP server that can flip to OAuth authorization required on demand. */
async function startOAuthMcpServer(): Promise<{
    baseUrl: string
    setMode: (mode: ServerMode) => void
    close: () => Promise<void>
}> {
    let mode: ServerMode = "healthy"
    let baseUrl = ""

    const respondJson = (res: import("node:http").ServerResponse, status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" })
        res.end(JSON.stringify(body))
    }

    const httpServer = createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1")

        if (req.method === "GET") {
            if (
                url.pathname === "/.well-known/oauth-protected-resource" ||
                url.pathname === "/.well-known/oauth-protected-resource/mcp"
            ) {
                respondJson(res, 200, { resource: `${baseUrl}/mcp`, authorization_servers: [baseUrl] })
                return
            }
            if (url.pathname === "/.well-known/oauth-authorization-server") {
                respondJson(res, 200, {
                    issuer: baseUrl,
                    authorization_endpoint: `${baseUrl}/authorize`,
                    token_endpoint: `${baseUrl}/token`,
                    registration_endpoint: `${baseUrl}/register`,
                    response_types_supported: ["code"],
                    grant_types_supported: ["authorization_code", "refresh_token"],
                    code_challenge_methods_supported: ["S256"],
                    token_endpoint_auth_methods_supported: ["none"],
                })
                return
            }
            res.writeHead(405, { allow: "POST" })
            res.end()
            return
        }

        if (req.method === "POST" && url.pathname === "/register") {
            const metadata = (await readJsonBody(req)) ?? {}
            respondJson(res, 201, {
                ...metadata,
                client_id: "e2e-oauth-client",
                client_id_issued_at: Math.floor(Date.now() / 1000),
            })
            return
        }

        if (req.method !== "POST" || url.pathname !== "/mcp") {
            res.writeHead(404)
            res.end()
            return
        }

        if (mode === "require-auth") {
            res.writeHead(401, {
                "content-type": "application/json",
                "www-authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
            })
            res.end(JSON.stringify({ error: "authorization_required" }))
            return
        }

        const message = await readJsonBody(req)
        if (!message) {
            res.writeHead(400)
            res.end()
            return
        }

        const { id, method, params } = message
        if (method === "initialize") {
            res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "e2e-oauth-session" })
            res.end(
                JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    result: {
                        protocolVersion: params?.protocolVersion ?? "2025-06-18",
                        capabilities: { tools: {} },
                        serverInfo: { name: SERVER_NAME, version: "1.0.0" },
                    },
                }),
            )
            return
        }

        if (id === undefined || method === "notifications/initialized") {
            res.writeHead(202)
            res.end()
            return
        }

        if (method === "tools/list") {
            respondJson(res, 200, {
                jsonrpc: "2.0",
                id,
                result: {
                    tools: [
                        {
                            name: TOOL_NAME,
                            description: "E2E OAuth MCP echo tool",
                            inputSchema: { type: "object", properties: {} },
                        },
                    ],
                },
            })
            return
        }

        if (method === "tools/call") {
            respondJson(res, 200, {
                jsonrpc: "2.0",
                id,
                result: { content: [{ type: "text", text: TOOL_RESULT }] },
            })
            return
        }

        if (method === "resources/list") {
            respondJson(res, 200, { jsonrpc: "2.0", id, result: { resources: [] } })
            return
        }
        if (method === "resources/templates/list") {
            respondJson(res, 200, { jsonrpc: "2.0", id, result: { resourceTemplates: [] } })
            return
        }
        if (method === "prompts/list") {
            respondJson(res, 200, { jsonrpc: "2.0", id, result: { prompts: [] } })
            return
        }

        respondJson(res, 200, { jsonrpc: "2.0", id, result: {} })
    })

    await new Promise<void>((resolve, reject) => {
        httpServer.once("error", reject)
        httpServer.listen(0, "127.0.0.1", resolve)
    })
    const address = httpServer.address()
    if (!address || typeof address === "string") throw new Error("Mock MCP server did not bind to a TCP port")
    baseUrl = `http://127.0.0.1:${address.port}`

    return {
        baseUrl,
        setMode(next) {
            mode = next
        },
        async close() {
            httpServer.closeAllConnections?.()
            await new Promise<void>((resolve) => httpServer.close(() => resolve()))
        },
    }
}

async function configureOAuthServer(docsDir: string, baseUrl: string): Promise<void> {
    const file = mcpSettingsPath(docsDir)
    await mkdir(path.dirname(file), { recursive: true })
    const settings = {
        mcpServers: {
            [SERVER_NAME]: {
                type: "streamableHttp",
                url: `${baseUrl}/mcp`,
                disabled: false,
                timeout: 60,
            },
        },
    }
    await writeFile(file, `${JSON.stringify(settings, null, 2)}\n`, "utf8")
}

async function readDisabledAutoApprove(docsDir: string): Promise<string[] | undefined> {
    const settings = JSON.parse(await readFile(mcpSettingsPath(docsDir), "utf8")) as {
        mcpServers?: Record<string, { disabledAutoApprove?: string[] }>
    }
    return settings.mcpServers?.[SERVER_NAME]?.disabledAutoApprove
}

async function openMcpConfigure(sidebar: Frame): Promise<void> {
    await sidebar.getByRole("button", { name: "Show MCP Servers", exact: true }).click()
    await sidebar.getByRole("button", { name: "Go to MCP server settings", exact: true }).click()
    await expect(sidebar.getByRole("heading", { name: "MCP Servers", exact: true })).toBeVisible()
}

async function returnToChat(sidebar: Frame): Promise<void> {
    await sidebar.getByRole("button", { name: "Done", exact: true }).click()
    await expect(sidebar.getByTestId("chat-input")).toBeVisible()
}

async function closeTask(sidebar: Frame): Promise<void> {
    const close = sidebar.getByRole("button", { name: "Close Task", exact: true })
    await expect(close).toBeVisible()
    await close.click()
    await expect(close).toHaveCount(0)
    const input = sidebar.getByTestId("chat-input")
    await expectComposerPlaceholder(input, "Type your task here...")
}

async function sendTask(sidebar: Frame, text: string): Promise<void> {
    const input = sidebar.getByTestId("chat-input")
    await expect(input).toBeEnabled()
    await input.fill(text)
    await sidebar.getByTestId("send-button").click()
    await expect(sidebar.getByText(text, { exact: true }).first()).toBeVisible()
}

e2e(
    "MCP OAuth - auto-approved tool returns an authorization error after authorization failure",
    async ({ dlineDocsDir, helper, server, sidebar, userDataDir }) => {
        e2e.setTimeout(240_000)
        const mcp = await startOAuthMcpServer()
        try {
            await helper.signin(sidebar)
            await configureOAuthServer(dlineDocsDir, mcp.baseUrl)

            await e2e.step("auto-approve starts denied and the user opts the tool in", async () => {
                await openMcpConfigure(sidebar)
                const row = sidebar.getByText(SERVER_NAME, { exact: true }).filter({ visible: true })
                await expect(row).toHaveCount(1, { timeout: 60_000 })
                await row.click()
                await expect(sidebar.getByText("Tools (1)", { exact: true })).toBeVisible({ timeout: 60_000 })
                const checkbox = sidebar.locator(`vscode-checkbox[data-tool="${TOOL_NAME}"]`)
                await expect(checkbox).toBeVisible()
                const checked = () => checkbox.evaluate((element) => Boolean((element as HTMLInputElement).checked))
                await expect.poll(checked).toBe(false)
                await checkbox.focus()
                await checkbox.press("Space")
                await expect.poll(checked).toBe(true)
                await expect.poll(async () => readDisabledAutoApprove(dlineDocsDir)).toEqual([])
                await returnToChat(sidebar)
            })

            await e2e.step("an auto-approved MCP call runs without manual approval", async () => {
                server.resetOpenAiMock()
                server.enqueueOpenAiResponses(
                    {
                        type: "tool",
                        id: "call_oauth_healthy",
                        name: "use_mcp_tool",
                        arguments: { server_name: SERVER_NAME, tool_name: TOOL_NAME, arguments: "{}" },
                    },
                    {
                        type: "tool",
                        id: "call_oauth_healthy_done",
                        name: "attempt_completion",
                        arguments: { result: HEALTHY_DONE },
                        expectedToolResults: [{ callId: "call_oauth_healthy", contentIncludes: TOOL_RESULT }],
                    },
                )
                await sendTask(sidebar, "Call the OAuth MCP echo tool once.")
                await expect(sidebar.getByText(HEALTHY_DONE, { exact: false }).last()).toBeVisible({ timeout: 60_000 })
                await expect(sidebar.getByText("Approve", { exact: true })).toHaveCount(0)
                const consumed = server.getMockConsumptions(TARGET)
                expect(consumed.map((entry) => entry.toolName)).toEqual(["use_mcp_tool", "attempt_completion"])
                for (const request of consumed) expect(request.contractError).toBeUndefined()
                await closeTask(sidebar)
            })

            await e2e.step("restart turns the server into an authorization-required server", async () => {
                mcp.setMode("require-auth")
                await sidebar.getByRole("button", { name: "Show MCP Servers", exact: true }).click()
                const row = sidebar.getByText(SERVER_NAME, { exact: true }).filter({ visible: true })
                await expect(row).toHaveCount(1, { timeout: 60_000 })
                await sidebar.getByRole("button", { name: "Restart Server", exact: true }).click()
                const authenticate = sidebar.getByRole("button", { name: "Authenticate", exact: true })
                await expect(authenticate).toBeVisible({ timeout: 60_000 })
                await expect(sidebar.getByRole("button", { name: "Retry Connection", exact: true })).toBeEnabled()
                await sidebar.getByRole("button", { name: "Go to MCP server settings", exact: true }).click()
                await expect(sidebar.getByRole("heading", { name: "MCP Servers", exact: true })).toBeVisible()
                await expect(authenticate).toBeVisible()
                await returnToChat(sidebar)
            })

            await e2e.step("the auto-approved call returns an authorization error without manual approval", async () => {
                server.resetOpenAiMock()
                server.enqueueOpenAiResponses(
                    {
                        type: "tool",
                        id: "call_oauth_auth_failed",
                        name: "use_mcp_tool",
                        arguments: { server_name: SERVER_NAME, tool_name: TOOL_NAME, arguments: "{}" },
                    },
                    {
                        type: "tool",
                        id: "call_oauth_auth_failed_done",
                        name: "attempt_completion",
                        arguments: { result: AUTH_FAILED_DONE },
                        expectedToolResults: [{ callId: "call_oauth_auth_failed", contentIncludes: "authorization failed" }],
                    },
                )
                await sendTask(sidebar, "Call the OAuth MCP echo tool after authorization failed.")
                await expect(sidebar.getByText(AUTH_FAILED_DONE, { exact: false }).last()).toBeVisible({ timeout: 60_000 })
                await expect(sidebar.getByText("Approve", { exact: true })).toHaveCount(0)
                await expect(
                    sidebar.getByText(`MCP server '${SERVER_NAME}' authorization failed`, { exact: false }).first(),
                ).toBeVisible()
                const consumed = server.getMockConsumptions(TARGET)
                expect(consumed.map((entry) => entry.toolName)).toEqual(["use_mcp_tool", "attempt_completion"])
                for (const request of consumed) expect(request.contractError).toBeUndefined()
                expect(server.getRequestCount(TARGET)).toBe(2)
            })

            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
        } finally {
            await mcp.close()
        }
    },
)

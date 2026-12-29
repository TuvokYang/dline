import type { ToolUse } from "@core/assistant-message"
import { mcpStartFor, parseMcpServerResponse } from "@shared/chat/mcpResponseRows"
import type { UiMessage, UiSay } from "@shared/ExtensionMessage"
import { DlineDefaultTool } from "@shared/tools"
import { describe, expect, it, vi } from "vitest"
import { McpHub } from "@/services/mcp/McpHub"
import { AccessMcpResourceHandler } from "../../tools/handlers/AccessMcpResourceHandler"
import { UseMcpToolHandler } from "../../tools/handlers/UseMcpToolHandler"
import { DefaultToolHandlerState } from "../../tools/state/ToolHandlerState"
import { ToolCallProgress } from "../../tools/ToolCallSideEffects"
import type { TaskConfig } from "../../tools/types/TaskConfig"

vi.mock("@/services/telemetry", () => ({ telemetryService: { captureToolUsage: vi.fn() } }))
vi.mock("../../tools/utils/ToolHookUtils", () => ({ ToolHookUtils: { runPreToolUseIfEnabled: async () => {} } }))

describe("MCP activity from admission to response", () => {
    it.each([
        [DlineDefaultTool.MCP_USE, 75, false],
        [DlineDefaultTool.MCP_USE, 75, true],
        [DlineDefaultTool.MCP_ACCESS, 60, false],
    ] as const)("links %s timing and progress to the executed request (%i s, isError=%s)", async (name, seconds, isError) => {
        const messages: UiMessage[] = []
        const updates: string[] = []
        const server = { name: "fixture", status: "connected", config: JSON.stringify({ command: "fixture", timeout: 75 }) }
        const request = vi.fn(async (_method: unknown, _schema: unknown, _options?: { timeout: number }) => ({
            isError,
            content: [{ type: "text", text: "done" }],
            contents: [{ text: "done" }],
        }))
        // Exercise the hub's request path without constructing connections, watchers or a real transport.
        const mcpHub = Object.assign(Object.create(McpHub.prototype), {
            connections: [{ server, client: { request } }],
            getPendingNotifications: () => [],
            telemetryService: { captureMcpToolCall: vi.fn() },
        })
        const config = {
            api: { getModel: () => ({ id: "fixture", info: {} }) },
            taskState: new DefaultToolHandlerState(),
            capabilityToggles: { mcpServers: { fixture: true } },
            services: {
                mcpHub,
                stateManager: { resolveApiConfiguration: () => ({ configuration: {} }), getGlobalSettingsKey: () => "act" },
            },
            callbacks: {
                updateFCListFromToolResponse: async (update: string) => {
                    updates.push(update)
                    return { kind: "applied" }
                },
                say: async (say: UiSay, text?: string) => {
                    const ts = 100 + messages.length
                    messages.push({ type: "say", say, text, ts })
                    if (say === "mcp_server_request_started") server.config = JSON.stringify({ command: "fixture", timeout: 90 })
                    return ts
                },
            },
        } as unknown as TaskConfig
        const params = { server_name: "fixture", tool_name: "check", uri: "fixture://data", arguments: '{"timeout":3}' }
        const handler = name === DlineDefaultTool.MCP_USE ? new UseMcpToolHandler() : new AccessMcpResourceHandler()
        const call = { name, params: { ...params, task_progress: "- [x] Inspect" }, ts: 42, partial: false } as ToolUse
        const progress = new ToolCallProgress(config, call, name)
        const result = await progress.finish(await handler.execute(config, call))
        expect(updates).toEqual(isError ? [] : ["- [x] Inspect"])
        if (isError) expect(result).toMatchObject({ failure: { stage: "remote", code: "remote_tool_error" } })
        expect(mcpStartFor(messages, 1, 100)).toEqual({ startedAt: 101, timeoutSeconds: seconds })
        expect(request).toHaveBeenCalledOnce()
        if (name === DlineDefaultTool.MCP_USE) expect(request.mock.calls[0][2]?.timeout).toBe(75_000)
        expect(parseMcpServerResponse(messages[2].text)).toMatchObject({
            requestTs: 100,
            responses: [isError ? "Error:\ndone" : "done"],
        })
    })
})

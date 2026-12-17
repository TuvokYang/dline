import type { UiMessage } from "@shared/ExtensionMessage"
import type { LoadCapabilityPayload } from "@shared/load-capabilities"
import {
    CancelTaskActivitiesResponse,
    FinishTaskActivitiesResponse,
    RetryTaskActivitiesResponse,
    TaskActivity,
    TaskActivityUpdate,
} from "@shared/proto/dline/task"
import { spyOn } from "storybook/test"
import { TaskServiceClient } from "@/services/grpc-client"

const now = Date.now()
const commandExamples = [
    ["pending", "foreground", "npm run check", ""],
    ["running", "background", "npm run test:watch", "Watching workspace changes…"],
    ["completed", "foreground", "npm run test:unit", "Loading tests…\n12 passed"],
    ["failed", "foreground", "npm run test:connection", "Connection timed out"],
    ["cancelled", "background", "npm run preview", "Preview stopped"],
    ["interrupted", "background", "npm run test:integration", ""],
    ["skipped", "foreground", "npm run coverage", ""],
] as const
const commands: UiMessage[] = commandExamples.map(([status, mode, command, output], index) => ({
    ts: now - 107400 + index * 600,
    type: "say",
    say: "command",
    text: command,
    activityId: `preview-command-${index}`,
    command,
    commandExecutionMode: mode,
    commandOutput: output,
    commandStatus: status,
    commandWorkingDirectory: "workspace/app",
    exitCode: status === "completed" ? 0 : status === "failed" ? 1 : undefined,
}))

const capabilities: LoadCapabilityPayload[] = [
    {
        tool: "loadCapability",
        kind: "skill",
        name: "workspace-check",
        status: "completed",
        source: "project",
        body: "检查连接并核对重试记录。",
    },
    {
        tool: "loadCapability",
        kind: "workflow",
        name: "verify-connection",
        status: "completed",
        source: "project",
        body: "验证配置、连接和取消。",
    },
    {
        tool: "loadCapability",
        kind: "mcp",
        name: "workspace.health",
        status: "completed",
        source: "mcp",
        details: [{ label: "path", value: "workspace/app" }],
    },
]
const requestTs = now - 100000

function mcpCall(ts: number, serverName: string, toolName: string, args: Record<string, unknown>): UiMessage {
    return {
        ts,
        type: "say",
        say: "use_mcp_server",
        text: JSON.stringify({ type: "use_mcp_tool", serverName, toolName, arguments: JSON.stringify(args) }),
    }
}

function mcpResponse(requestTs: number, response: string, isError: boolean): UiMessage {
    return {
        ts: requestTs + 100,
        type: "say",
        say: "mcp_server_response",
        text: JSON.stringify({ type: "mcp_server_response", requestTs, responses: [response], isError }),
    }
}

const agents = [
    {
        jobId: "inspect",
        subagentName: "reviewer",
        task: "核对工作区连接状态",
        context: "检查 workspace/app 的连接记录，确认重试与取消的先后顺序。",
        status: "running",
        background: true,
    },
    {
        jobId: "check",
        subagentName: "tester",
        task: "验证超时后重连",
        context: "在隔离环境模拟连接超时，不修改原始配置。",
        status: "failed",
        error: "Connection timed out",
    },
    {
        jobId: "compare",
        subagentName: "reviewer",
        task: "检查配置差异",
        context: "对比切换工作区前后的配置。",
        status: "completed",
        result: "原配置未变更。",
    },
]

export const toolPreview: UiMessage[] = [
    ...commands,
    ...capabilities.map(
        (loadCapability, index): UiMessage => ({
            ts: requestTs - 3000 + index * 1000,
            type: "say",
            say: "tool",
            text: JSON.stringify({ tool: "loadCapability", loadCapability }),
        }),
    ),
    mcpCall(requestTs, "workspace", "health", {
        path: "app",
        checks: ["settings", "history", "connection"],
        retries: 3,
        timeout: 60,
    }),
    mcpResponse(requestTs, "Connection restored", false),
    mcpCall(requestTs + 300, "workspace", "connect", { path: "app", timeout: 30 }),
    mcpResponse(requestTs + 300, "Connection timed out after 30 seconds.", true),
    mcpCall(requestTs + 600, "easyeda-oauth", "check_session", { project: "workspace/app" }),
    {
        ts: requestTs + 1000,
        type: "say",
        say: "subagent",
        text: JSON.stringify({
            status: "running",
            items: agents.map((item, index) => ({ ...item, index, prompt: item.task })),
        }),
    },
]

export function mockActivities() {
    const rows = [
        ...commands.map((row) =>
            TaskActivity.create({
                activityId: row.activityId,
                title: row.command,
                kind: "command",
                detail: row.command,
                executionMode: row.commandExecutionMode,
                timeoutSeconds: row.commandStatus === "running" ? 1800 : row.commandStatus === "pending" ? 60 : undefined,
                output: row.commandOutput,
                status: row.commandStatus === "pending" ? "awaiting_approval" : row.commandStatus,
                cancellable: row.commandStatus === "running",
                createdAt: row.ts,
                updatedAt: row.ts + 1000,
                finishedAt: row.commandStatus === "running" || row.commandStatus === "pending" ? undefined : row.ts + 1000,
            }),
        ),
        ...agents.map((agent) =>
            TaskActivity.create({
                activityId: agent.jobId,
                title: agent.task,
                kind: "subagent",
                detail: `<task>${agent.task}</task>\n<context>${agent.context}</context>`,
                executionMode: agent.background ? "background" : "foreground",
                status: agent.status,
                error: agent.error,
                result: agent.result,
                cancellable: agent.status === "running",
                finishable: agent.status === "running",
                retryable: agent.status === "failed",
                createdAt: requestTs + 1000,
                updatedAt: requestTs + 2000,
                finishedAt: agent.status === "running" ? undefined : requestTs + 2000,
                events: [
                    {
                        sequence: 1,
                        kind: "tool_call",
                        toolName: "load_skill",
                        summary: "workspace-check",
                        toolStatus: "completed",
                    },
                ],
            }),
        ),
    ]
    const listeners = new Set<() => void>()
    function update(ids: string[], status: string) {
        for (const row of rows.filter((item) => ids.includes(item.activityId))) {
            row.status = status
            row.updatedAt = Date.now()
            row.finishedAt = status === "running" ? undefined : row.updatedAt
            row.cancellable = status === "running"
            row.finishable = row.kind === "subagent" && row.cancellable
            row.retryable = false
            row.error = undefined
        }
        for (const publish of listeners) publish()
    }
    const cancel = spyOn(TaskServiceClient, "cancelTaskActivities").mockImplementation(async ({ activityIds }) => {
        update(activityIds, "cancelled")
        return CancelTaskActivitiesResponse.create({ cancelledActivityIds: activityIds })
    })
    const finish = spyOn(TaskServiceClient, "finishTaskActivities").mockImplementation(async ({ activityIds }) => {
        update(activityIds, "completed")
        return FinishTaskActivitiesResponse.create({ finishedActivityIds: activityIds })
    })
    const retry = spyOn(TaskServiceClient, "retryTaskActivities").mockImplementation(async ({ activityIds }) => {
        update(activityIds, "running")
        return RetryTaskActivitiesResponse.create({ retriedActivityIds: activityIds })
    })
    const subscription = spyOn(TaskServiceClient, "subscribeToTaskActivities").mockImplementation((request, observer) => {
        const publish = () =>
            observer.onResponse?.(
                TaskActivityUpdate.create({
                    ...request,
                    snapshot: true,
                    activities: rows.map((row) => ({ ...row, taskId: request.taskId })),
                }),
            )
        listeners.add(publish)
        publish()
        return () => listeners.delete(publish)
    })
    return () => {
        listeners.clear()
        for (const spy of [subscription, cancel, finish, retry]) spy.mockRestore()
    }
}

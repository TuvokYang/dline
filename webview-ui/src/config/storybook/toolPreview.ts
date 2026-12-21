import type { UiMessage } from "@shared/ExtensionMessage"
import type { FilesystemOperationPresentation } from "@shared/filesystem-operation"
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

export function layoutFileOperations(): UiMessage[] {
    const empty = { created: 0, removed: 0, modified: 0, failed: 0, pending: 0 }
    const base = {
        entryKind: "file",
        scope: "workspace",
        recursive: false,
        overwrite: false,
        destructive: false,
        status: "completed",
        counts: { ...empty, created: 1 },
    } as const
    const move = { ...base, destructive: true, counts: { ...empty, created: 1, removed: 1 } }
    const operations: FilesystemOperationPresentation[] = [
        { ...base, operation: "create", entryKind: "directory", source: "tests/fixtures" },
        {
            ...base,
            operation: "copy",
            source: "reports/log.txt",
            destination: "archive/log.txt",
            status: "running",
            counts: undefined,
        },
        { ...base, operation: "copy", source: "config/example.json", destination: "tests/fixtures/local.json" },
        { ...move, operation: "move", source: "tests/retry.ts", destination: "tests/integration/retry.ts" },
        { ...move, operation: "rename", source: "tests/old.test.ts", destination: "tests/session.test.ts" },
        { ...base, operation: "delete", source: "tests/legacy.json", destructive: true, counts: { ...empty, removed: 1 } },
        {
            ...move,
            operation: "move",
            source: "config/local.json",
            destination: "tests/fixtures/local.json",
            status: "failed",
            failureCode: "target_exists",
            counts: { ...empty, failed: 1 },
        },
    ]
    return operations.map((item, index) => ({
        ts: Date.now() - (2.45 - index / 10) * 60000,
        type: "say",
        say: "tool",
        text: JSON.stringify({
            operationIsLocatedInWorkspace: true,
            tool: "filesystemOperation",
            path: item.source,
            filesystemOperation: item,
        }),
        partial: item.status === "running",
    }))
}

const now = Date.now()
const testResults = Array.from({ length: 80 }, (_, index) => `PASS session-${index + 1}.test.ts`)
const commandExamples = [
    ["pending", "foreground", "npm run check", ""],
    [
        "running",
        "background",
        `npm run test:watch -- ${testResults.map((line) => line.slice(5)).join(" ")}`,
        [...testResults, "Watching workspace changes…"].join("\n"),
    ],
    ["completed", "foreground", "npm run test:unit", [...testResults, `${testResults.length} passed`].join("\n")],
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
    logPath: status === "running" ? "tmp/command-logs/command_watch.log" : undefined,
    exitCode: status === "completed" ? 0 : status === "failed" ? 1 : undefined,
}))

function loadedDocument(kind: "skill" | "workflow", name: string, description: string, body: string): LoadCapabilityPayload {
    const source = "project"
    const path = kind === "skill" ? `.agents/skills/${name}/SKILL.md` : `.agents/workflows/${name}.md`
    return {
        tool: "loadCapability",
        kind,
        name,
        source,
        enabled: true,
        status: "completed",
        summary: `${name}: ${description}`,
        details: [
            { label: "Name", value: name },
            { label: "Description", value: description },
            { label: "Source", value: source },
            { label: "Path", value: path },
            { label: "Enabled", value: "yes" },
        ],
        body,
    }
}

const capabilities: LoadCapabilityPayload[] = [
    loadedDocument(
        "skill",
        "workspace-check",
        "检查工作区连接失败、重试和取消记录，区分连接超时与用户主动取消，核对恢复后的状态。",
        `# 工作区连接检查

## 检查范围
- 对比同一工作区的连接记录。
- 使用已有记录，不发起新连接。
- 保留用户修改的配置。

## 状态判断
1. 按请求标识匹配开始和结束事件。
2. 区分超时、主动取消和服务端拒绝。
3. 对照重试记录确认事件顺序。

## 取消与恢复
- 取消后不再进入下一次重试。
- 重开任务时保留已确认的终态。
- 缺少结束记录时，不推断执行成功。

## 输出
列出检查范围、关键事件和未确认项。

${Array.from({ length: 80 }, (_, i) => `- 核对样例 ${i + 1} 的状态与时间。`).join("\n")}`,
    ),
    loadedDocument(
        "workflow",
        "verify-connection",
        "验证连接配置和用户取消后的状态。",
        "# 连接验证\n\n1. 核对工作区配置。\n2. 检查连接和重试记录。\n3. 确认取消后没有再次连接。",
    ),
    {
        tool: "loadCapability",
        kind: "mcp",
        name: "workspace.health",
        status: "completed",
        source: "mcp",
        summary: "workspace.health: 检查工作区连接状态和最近的重试记录。",
        details: [
            { label: "Server", value: "workspace" },
            { label: "Tool", value: "health" },
            { label: "Description", value: "检查工作区连接状态和最近的重试记录。" },
            { label: "Input schema", value: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
            { label: "Usage", value: "workspace.health" },
            { label: "Available", value: "yes" },
        ],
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

function mcpStart(requestTs: number, timeoutSeconds: number): UiMessage {
    return {
        ts: requestTs + 10,
        type: "say",
        say: "mcp_server_request_started",
        text: JSON.stringify({ requestTs, timeoutSeconds }),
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
            text: JSON.stringify(loadCapability),
        }),
    ),
    mcpCall(requestTs, "workspace", "health", {
        path: "app",
        checks: ["settings", "history", "connection"],
        retries: 3,
        timeout: 60,
    }),
    mcpStart(requestTs, 60),
    mcpResponse(requestTs, "Connection restored", false),
    mcpCall(requestTs + 300, "workspace", "connect", { path: "app", timeout: 30 }),
    mcpStart(requestTs + 300, 30),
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

/** Simulate the command message patches the host publishes alongside activity updates. */
export function previewCommand(message: UiMessage, activities: readonly TaskActivity[]): UiMessage {
    if (message.say !== "command" || !message.activityId) return message
    const run = activities.find((activity) => activity.activityId === message.activityId)
    if (!run || (run.status !== "running" && run.status !== "cancelled")) return message
    return { ...message, commandStatus: run.status, commandOutput: run.output }
}

export function mockActivities({ stream = false } = {}) {
    const rows = [
        ...commands.map((row) =>
            TaskActivity.create({
                activityId: row.activityId,
                title: row.command,
                kind: "command",
                detail: row.command,
                executionMode: row.commandExecutionMode,
                timeoutSeconds: row.commandStatus === "pending" ? 60 : 1800,
                output: row.commandOutput,
                logPath: row.logPath,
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
                timeoutSeconds: 1200,
                runtime: {
                    profileName: "Workspace review",
                    providerId: "opencode",
                    modelId: "deepseek-v4.1-flash",
                    apiFormat: "OpenAI Responses",
                    thinkingEnabled: true,
                    reasoningEffort: "high",
                },
                metrics: {
                    toolCalls: 1,
                    inputTokens: 2400,
                    outputTokens: 710,
                    cacheWriteTokens: 600,
                    cacheReadTokens: 9000,
                    cacheHitRate: 75,
                    contextTokens: 32000,
                    contextWindow: 200000,
                    totalCost: 0.026,
                    currency: "USD",
                },
                retryable: agent.status === "failed",
                createdAt: requestTs + 1000,
                updatedAt: requestTs + 2000,
                finishedAt: agent.status === "running" ? undefined : requestTs + 2000,
                events: [
                    {
                        sequence: 1,
                        kind: "tool_call",
                        toolCallId: "read-skill",
                        toolName: "load_skill",
                        summary: "workspace-check",
                        toolStatus: "started",
                    },
                    {
                        sequence: 2,
                        kind: "tool_result",
                        toolCallId: "read-skill",
                        toolName: "load_skill",
                        text: "检查连接并核对重试记录。",
                        toolStatus: "completed",
                    },
                ],
            }),
        ),
    ]
    const listeners = new Set<() => void>()
    const watch = rows.find((row) => row.kind === "command" && row.status === "running")
    let timer: number | undefined
    if (stream && watch) {
        let line = testResults.length
        timer = window.setInterval(() => {
            if (watch.status !== "running" || line >= testResults.length + 30) {
                window.clearInterval(timer)
                return
            }
            watch.output += `\nPASS session-${++line}.test.ts`
            for (const publish of listeners) publish()
        }, 1000)
    }
    function update(ids: string[], status: string) {
        for (const row of rows.filter((item) => ids.includes(item.activityId))) {
            row.status = status
            row.updatedAt = Date.now()
            if (status === "running") row.createdAt = row.updatedAt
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
        window.clearInterval(timer)
        listeners.clear()
        for (const spy of [subscription, cancel, finish, retry]) spy.mockRestore()
    }
}

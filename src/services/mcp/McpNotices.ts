import { StateManager } from "@core/storage/StateManager"
import type { LoggingLevel } from "@modelcontextprotocol/sdk/types.js"
import { resolveUiLanguage, type UiLanguage } from "@shared/UiLanguage"
import { HostProvider } from "@/hosts/host-provider"
import { HostRegistryInfo } from "@/registry"
import { ShowMessageType } from "@/shared/proto/dline/host/window"

/** Only the event and the configured server label cross the notification boundary. */
const messages = {
    tools: { en: "The tool list changed.", "zh-CN": "工具列表已变更。" },
    resources: { en: "The resource list changed.", "zh-CN": "资源列表已变更。" },
    resource: { en: "A subscribed resource was updated.", "zh-CN": "订阅的资源已更新。" },
    prompts: { en: "The prompt list changed.", "zh-CN": "提示词列表已变更。" },
    roots: { en: "The workspace roots changed.", "zh-CN": "工作区根目录已变更。" },
    ready: { en: "Initialization finished.", "zh-CN": "初始化已完成。" },
    cancelled: { en: "A request was cancelled.", "zh-CN": "请求已取消。" },
    progress: { en: "The server reported progress.", "zh-CN": "执行进度已更新。" },
    task: { en: "A task changed status.", "zh-CN": "任务状态已变更。" },
    input: { en: "The input request ended.", "zh-CN": "信息收集已结束。" },
    notice: { en: "The server sent a notification.", "zh-CN": "收到服务通知。" },
    debug: { en: "The server reported diagnostic information.", "zh-CN": "服务发来了诊断信息。" },
    warning: { en: "The server reported a warning.", "zh-CN": "服务发出了警告。" },
    error: { en: "The server reported an error.", "zh-CN": "服务报告了错误。" },
    invalidJson: { en: "Check the JSON syntax in MCP settings.", "zh-CN": "请检查 MCP 设置的 JSON 语法。" },
    invalidSettings: { en: "Check the fields in MCP settings.", "zh-CN": "请检查 MCP 设置中的字段。" },
    restarting: { en: "Reconnecting…", "zh-CN": "正在重新连接…" },
    connected: { en: "Connected.", "zh-CN": "连接成功。" },
    connectionFailed: { en: "Could not reconnect.", "zh-CN": "重新连接失败。" },
    stateFailed: { en: "Could not change the server state.", "zh-CN": "未能更改服务启用状态。" },
    timeoutFailed: { en: "Could not update the timeout.", "zh-CN": "未能更改超时时间。" },
    authenticated: { en: "Authentication succeeded.", "zh-CN": "身份验证成功。" },
    authFailed: { en: "Authentication failed. Try signing in again.", "zh-CN": "身份验证失败，请重新登录。" },
} satisfies Record<string, Record<UiLanguage, string>>

type Notice = keyof typeof messages

const events = new Map<string, Notice>([
    ["notifications/tools/list_changed", "tools"],
    ["notifications/resources/list_changed", "resources"],
    ["notifications/resources/updated", "resource"],
    ["notifications/prompts/list_changed", "prompts"],
    ["notifications/roots/list_changed", "roots"],
    ["notifications/initialized", "ready"],
    ["notifications/cancelled", "cancelled"],
    ["notifications/progress", "progress"],
    ["notifications/tasks/status", "task"],
    ["notifications/elicitation/complete", "input"],
])

function language() {
    return resolveUiLanguage(StateManager.get().getUiLanguagePreference(), HostRegistryInfo.get()?.displayLanguage)
}

export function serverEvent(method: string): Notice {
    return events.get(method) ?? "notice"
}

const severity = {
    debug: "debug",
    info: "notice",
    notice: "notice",
    warning: "warning",
    error: "error",
    critical: "error",
    alert: "error",
    emergency: "error",
} as const satisfies Record<LoggingLevel, Notice>

/** Log payloads can contain serialized calls, credentials and server diagnostics. */
export function logNotice(level: LoggingLevel): string {
    return messages[severity[level]][language()]
}

export function showMcpNotice(event: Notice, server?: string, type = ShowMessageType.INFORMATION) {
    const locale = language()
    const label = server ? `MCP ${server}` : "MCP"
    const text = messages[event][locale]
    void HostProvider.window.showMessage({ type, message: locale === "zh-CN" ? `${label}：${text}` : `${label}: ${text}` })
}

import type { FoldRoundUsage } from "@shared/chat/foldUsage"
import type { UiAsk, UiMessage, UiSayTool } from "@shared/ExtensionMessage"
import { inlinePreview, type MediaFormat } from "@shared/ui-preview"
import { isActivityFold } from "@/components/chat/chat-view/utils/chatRowKinds"
import { groupChatRows } from "@/components/chat/chat-view/utils/messageUtils"
import { layoutFileOperations, toolPreview } from "./toolPreview"

// Each section is its own transcript. In particular, two turn-ending asks must not share a round.
let timestamp = Date.now() - 90_000
function say(kind: NonNullable<UiMessage["say"]>, text: string, extra?: Partial<UiMessage>): UiMessage {
    return { ts: ++timestamp, type: "say", say: kind, text, ...extra }
}

function ask(kind: UiAsk, value: string | object): UiMessage {
    return { ts: ++timestamp, type: "ask", ask: kind, text: typeof value === "string" ? value : JSON.stringify(value) }
}

function tool(payload: UiSayTool, partial = false) {
    return say("tool", JSON.stringify({ operationIsLocatedInWorkspace: true, ...payload }), { partial })
}

function checkpoint(source?: UiMessage["checkpointSource"]) {
    return say("checkpoint_created", "", {
        lastCheckpointHash: ["sample-workspace"],
        checkpointSource: source ?? { kind: "round_start", turnId: `round-${timestamp}` },
    })
}

const file = "src/session.ts"
const code = "export const retries = 3"
const patch = "------- SEARCH\nexport const retries = 1\n=======\nexport const retries = 3\n+++++++ REPLACE"
const matches = [
    {
        file,
        line: 1,
        column: 14,
        originalText: "retries",
        newText: "attempts",
        diff: "-export const retries = 3\n+export const attempts = 3",
    },
]
const url = "https://example.invalid/session"
const task = "检查连接重试的边界条件"
const context = "只读核对连接超时和取消的先后顺序。\n在重试前检查连接状态，保留用户主动取消的结果，不访问真实服务。"
const plan = "# 连接恢复\n- [x] 核对超时\n- [ ] 验证取消后不会重连"
const request = () => say("api_req_started", JSON.stringify({ cost: 0.01 }))
const read = () => tool({ tool: "readFile", path: file, readLineStart: 1, readLineEnd: 8, content: code })
const edit = tool({ tool: "editedExistingFile", path: file, content: patch, startLineNumbers: [1] })
const resource = say(
    "use_mcp_server",
    JSON.stringify({ type: "access_mcp_resource", serverName: "workspace", uri: "local://status" }),
)
const image = { schemaVersion: 1, count: 1, prompt: "山峰与日落", requestId: "sample-image" } as const

/** A small local PNG, shared by the browser screenshot, transient preview and final artifact. */
function landscape() {
    const canvas = document.createElement("canvas")
    canvas.width = 320
    canvas.height = 160
    const ctx = canvas.getContext("2d")!
    ctx.fillStyle = "#426582"
    ctx.fillRect(0, 0, 320, 160)
    ctx.fillStyle = "#ffd78b"
    ctx.beginPath()
    ctx.arc(212, 72, 38, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = "#1d3546"
    ctx.fill(new Path2D("M0 133 L95 35 L190 122 L260 70 L320 124 V160 H0Z"))
    return canvas.toDataURL()
}

const screenshot = landscape()
export const sampleImage = {
    mimeType: "image/png",
    data: Uint8Array.from(atob(screenshot.split(",")[1]), (char) => char.charCodeAt(0)),
}
const preview = { id: "sample-preview", mimeType: "image/png", width: 320, height: 160, sequence: 1 } as const
const artifact = { ...preview, id: "sample-artifact", format: "png", byteLength: sampleImage.data.length } as const

// A silent two-frame WebM of the local landscape and its mirror. No media capture or remote requests.
const clip =
    "data:video/webm;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZ0GsFUmpZpoq17GDD0JARImIQJgAAAAAAABNgIFEV0GBRBZUrmubrpnXgQFzxYEBg4EBhoVWX1ZQOOCGsIFAuoEgH0O2dUFn54EAo0CygQAAgJAHAJ0BKkAAIAA+/WinTysloyIwG/oBYB+JZgDByUE9UByJBwGiYm1Er9P9afFFWLBltoHbZA+SPyIqqJY7xGkAK37AAAD+uG47JzxMPexqZP5OTQMXAjzdHENnczn+751E2W3D6Fi+LPTa5uOCB41DHgScEyPYhkTVhTOVGzl6eAuOxkEJM/xeDF5zCRSP7sSC4VxrqEwI9AjmJTSt8qsbSjAbgUbKaAXdQAAAAKNArIEDAICwBgCdASpAACAAPv16sFKrKCSiqBgKqWAfiWIAt0A07+DIYaFciYm1qRL7pqFTmoB5a/ySrkrsE1+n70+ggAD+nFkNoVLLq75Fi94i7gP++zIcWj17lol9IS5k4UAa17g5/3L49InrOxR4WUGMKG+TyyN6dxB1UOwIl9t6EzBGZgjwMFzOm3FVbia73Bg8vW2rkvT6nBKuejPzT+CoUjfqATNaFdzy2AA="

/** Both blocks of this fixture are independent VP8 keyframes. Rewrap the same bytes as WebP for WebM-less viewers. */
function clipFrames() {
    const bytes = atob(clip.split(",")[1])
    const images = ["\x81\x00\x00\x80", "\x81\x03\x00\x80"].map((header, index) => {
        const start = bytes.indexOf(header) + header.length
        const end = index === 0 ? bytes.indexOf("\x81\x03\x00\x80") - 3 : bytes.length
        const frame = bytes.slice(start, end)
        const padded = frame.length % 2 ? `${frame}\0` : frame
        const length = (n: number) => String.fromCharCode(n & 255, n >> 8, 0, 0)
        const webp = `RIFF${length(12 + padded.length)}WEBPVP8 ${length(frame.length)}${padded}`
        return `data:image/webp;base64,${btoa(webp)}`
    })
    return { interval: 0.768, images }
}

function savedPreview(title: string, content: string, mediaFormat?: MediaFormat, sourcePath?: string) {
    const ref = {
        title,
        previewId: `sample-${mediaFormat ?? "html"}`,
        versionId: "v1",
        framework: "html",
        mediaFormat,
        sourcePath,
    } as const
    const files = [{ path: mediaFormat ? `sample.${mediaFormat}` : "index.html", content }]
    const inline = inlinePreview(ref, files)
    if (mediaFormat === "webm" && inline?.kind === "media") {
        inline.poster = screenshot
        inline.frames = clipFrames()
    }
    return tool({ tool: "uiPreview", uiPreview: { ...ref, inline } })
}

export const compactionCategory = "压缩 · summarize_task / condense"
const summary = [
    "## 当前任务",
    task,
    "## 已确认的行为",
    "- 超时后最多重试三次。",
    "- 主动取消后不再重试。",
    "- 新的连接请求不复用上次的取消信号。",
    "## 接下来",
    context,
    "<task_progress>",
    plan,
    "</task_progress>",
].join("\n")

function longWebRequests() {
    const topics = ["timeout", "backoff", "retry limits", "cancellation", "reconnect", "session expiry", "jitter", "recovery"]
    const queries = topics.map(
        (topic) =>
            `session retry policy: ${topic} – how does a client recover from a dropped connection without replaying a request?`,
    )
    const items = Array.from({ length: 18 }, (_, index) => ({
        url: `${url}/reference/${index + 1}`,
        title: `Session reference ${index + 1}`,
        snippet: `Example ${index + 1}: ${queries[index % queries.length]}`,
    }))
    const target = `${url}?topics=${"retry,timeout,backoff,reconnect,".repeat(22)}cancellation`
    return [
        tool({
            tool: "webSearch",
            webSearch: {
                schemaVersion: 1,
                status: "completed",
                source: { id: "hosted-search", label: "OpenAI Web Search", execution: "hosted" },
                operation: { type: "search", queries },
                items,
            },
        }),
        tool({
            tool: "webFetch",
            path: target,
            webFetch: {
                schemaVersion: 1,
                status: "completed",
                source: { id: "browser", label: "Browser Web Fetch", execution: "dline" },
                url: target,
                prompt: queries.join("\n"),
                statusCode: 200,
                content: items.map((item) => `${item.title}\n${item.snippet}`).join("\n\n"),
            },
        }),
        tool({
            tool: "webSearch",
            webSearch: {
                schemaVersion: 1,
                status: "completed",
                operation: {
                    type: "find_in_page",
                    url,
                    pattern: "Retry a session only after checking for a cancellation signal",
                },
            },
        }),
    ]
}

const rounds = new Map<string, FoldRoundUsage>()
function measuredRequest(roundId: string, providerDurationMs: number, inputTokens: number, outputTokens: number) {
    const text = JSON.stringify({ request: roundId, cost: 0.01 })
    rounds.set(text, { roundId, providerDurationMs, inputTokens, outputTokens, usageQuality: "estimated" })
    return say("api_req_started", text)
}

const inspectTs = Date.now() - 500

function lookup(name: string, response = "OK") {
    const call = say(
        "use_mcp_server",
        JSON.stringify({ type: "use_mcp_tool", serverName: "workspace", toolName: name, arguments: "{}" }),
    )
    const result = { type: "mcp_server_response", requestTs: call.ts, responses: [response], isError: false }
    return [call, say("mcp_server_response", JSON.stringify(result))]
}

/** Mix folded segments and individual cards in one chat, without changing the user's folding preference. */
export const groupLayoutRows: typeof groupChatRows = (messages, visible, options) => {
    const usageByRequest = new Map<number, FoldRoundUsage[]>()
    for (const message of messages) {
        const record = message.say === "api_req_started" && message.text && rounds.get(message.text)
        if (record) usageByRequest.set(message.ts, [record])
    }
    const rows = groupChatRows(messages, visible, { ...options, level: "message_segment", usageByRequest })
    return rows.flatMap((row) => (isActivityFold(row) && !row._usage ? row._children : [row]))
}

export const samples: Record<string, UiMessage[]> = {
    "子代理 · use_subagent / use_subagents": [
        ...toolPreview.filter((row) => row.say === "subagent"),
        say(
            "subagent",
            JSON.stringify({
                status: "completed",
                items: [
                    {
                        index: 0,
                        subagentName: "reviewer",
                        task,
                        context,
                        prompt: task,
                        status: "completed",
                        result: "取消后未重连。",
                    },
                ],
            }),
        ),
    ],
    "命令 · execute_command / kill_command": [
        ...toolPreview.filter((row) => row.say === "command"),
        tool({ tool: "killCommand", path: "npm run preview", activityId: "preview-command-4", content: "Preview stopped" }),
    ],
    "MCP · use_mcp_tool / access_mcp_resource": [
        ...lookup("history_log", Array.from({ length: 100 }, (_, i) => `Session ${i + 1}: connection restored`).join("\n")),
        ...toolPreview.filter((row) =>
            ["use_mcp_server", "mcp_server_request_started", "mcp_server_response"].includes(row.say ?? ""),
        ),
        resource,
        say(
            "mcp_server_response",
            JSON.stringify({ type: "mcp_server_response", requestTs: resource.ts, responses: ["Ready"], isError: false }),
        ),
        say(
            "use_mcp_server",
            JSON.stringify({ type: "use_mcp_tool", serverName: "workspace", toolName: "inspect", arguments: "{}" }),
            { ts: inspectTs },
        ),
        say("mcp_server_request_started", JSON.stringify({ requestTs: inspectTs, timeoutSeconds: 120 }), { ts: inspectTs + 100 }),
    ],
    "能力 · load_skill / load_workflow / load_mcp / load_mcp_documentation": [
        ...toolPreview.filter((row) => row.say === "tool"),
        tool({
            tool: "loadCapability",
            loadCapability: { tool: "loadCapability", kind: "skill", name: "review", status: "loading" },
        }),
        tool({
            tool: "loadCapability",
            loadCapability: { tool: "loadCapability", kind: "workflow", name: "verify", status: "loading" },
        }),
        tool({ tool: "useSkill", path: "workspace-check", content: "检查当前工作区（历史消息）。" }),
        say("load_mcp_documentation", "MCP", { partial: true }),
        say("load_mcp_documentation", "MCP"),
    ],
    "文件操作 · filesystem_operation": layoutFileOperations(),
    "编辑 · write_to_file / new_rule / replace_in_file / apply_patch": [
        checkpoint(),
        tool({ tool: "newFileCreated", path: file, content: code }),
        tool({ tool: "newFileCreated", path: ".agents/rules/session.md", content: "# Session\nKeep cancellation explicit." }),
        edit,
        checkpoint({ kind: "pre_edit", toolTs: edit.ts, toolName: "replace_in_file" }),
        tool({
            tool: "editedExistingFile",
            path: "src/retry.ts",
            content: "*** Begin Patch\n*** Update File: src/retry.ts\n@@\n-return 1\n+return 3\n*** End Patch",
        }),
        tool({ tool: "fileDeleted", path: "src/legacy.ts", content: "-export const retry = false" }),
        tool({ tool: "editedExistingFile", path: "src/pending.ts", content: patch }, true),
    ],
    "批量修改 · rename / replace_text": [
        tool({ tool: "renameSymbol", path: file, content: "attempts", matches, count: 1, files: 1, dryRun: true }),
        tool({
            tool: "replaceText",
            path: "src/**/*.ts",
            regex: "retryDelay",
            content: "Replace: retryDelay -> retryDelayMs (2 files, 2 changes)",
            matches: [file, "src/retry.ts"].map((path, index) => ({
                file: path,
                line: 12 + index,
                column: 7,
                originalText: "retryDelay",
                newText: "retryDelayMs",
                diff: "- const retryDelay = 250\n+ const retryDelayMs = 250",
            })),
            count: 2,
            files: 2,
            dryRun: false,
        }),
    ],
    "读取 · read_file / list_files / list_code_definition_names / search_files / find_references": [
        read(),
        tool({ tool: "listFilesTopLevel", path: "src", content: "session.ts\nutils/" }),
        tool({ tool: "listFilesRecursive", path: "src", content: "session.ts\nutils/time.ts" }),
        tool({ tool: "listCodeDefinitionNames", path: "src", content: "session.ts\n1 | const retries" }),
        tool({ tool: "searchFiles", path: "src", regex: "retries", filePattern: "*.ts", content: `${file}\n1 | ${code}` }),
        tool({
            tool: "findReferences",
            path: file,
            symbolName: "retries",
            files: 1,
            count: 1,
            references: [{ file, line: 1, character: 14, context: code }],
        }),
    ],
    多轮请求与用量: [
        checkpoint(),
        measuredRequest("update", 30000, 3500, 1700),
        say("reasoning", "先核对重试上限，再检查服务的响应。"),
        tool({ tool: "editedExistingFile", path: "src/retry.ts", content: patch, startLineNumbers: [1] }),
        measuredRequest("inspect", 38000, 3900, 2400),
        ...lookup("inspect"),
        say("text", "配置已经更新。我会检查连接状态和最近的重试记录。"),
        checkpoint(),
        measuredRequest("check", 21000, 3000, 700),
        say("reasoning", "核对这次连接对应的记录。"),
        ...lookup("health"),
        measuredRequest("history", 23900, 4000, 800),
        ...lookup("history"),
        tool({ tool: "useSkill", path: "connection-check", content: "核对连接记录。" }),
    ],
    多文件读取: [
        checkpoint(),
        request(),
        ...(
            [
                ["reports/session.md", 1, 27],
                ["fixtures/workspace/session-retry-records.jsonl", 258, 329],
                ["src/app/documents.ts", 218, 358],
                ["src/tools/documents.ts", 121, 217],
                ["src/domain/document-names.ts", 1, 18],
                ["src/domain/record-store.ts", 18, 68],
            ] as const
        ).map(([path, readLineStart, readLineEnd]) => tool({ tool: "readFile", path, readLineStart, readLineEnd })),
    ],
    探索轮与检查点: [
        checkpoint(),
        request(),
        read(),
        checkpoint(),
        request(),
        tool({ tool: "searchFiles", regex: "retry", path: "src", content: "src/retry.ts\n1 | retry()" }),
    ],
    "浏览器 · browser_action": [
        checkpoint(),
        request(),
        say("browser_action_launch", url),
        say("browser_action_result", JSON.stringify({ currentUrl: url, screenshot, logs: "Ready" })),
        checkpoint(),
        request(),
        say("reasoning", "检查选中状态和控制台输出。"),
        say("browser_action", JSON.stringify({ action: "click", coordinate: "212,72" })),
        say(
            "browser_action_result",
            JSON.stringify({ currentUrl: url, screenshot, currentMousePosition: "212,72", logs: "Selected" }),
        ),
        checkpoint(),
        request(),
        say("browser_action", JSON.stringify({ action: "close" })),
    ],
    "网络与沙箱 · web_search / web_fetch / code_execution": [
        tool({
            tool: "webSearch",
            path: "session retry",
            webSearch: {
                schemaVersion: 1,
                status: "completed",
                source: { id: "local-search", label: "SearXNG", execution: "dline" },
                query: "session retry",
                items: [
                    { url, title: "Session", snippet: "Retry policy" },
                    { url: `${url}/backoff`, title: "Backoff", snippet: "Increase the interval between retries." },
                    { url: `${url}/cancel`, title: "Cancellation", snippet: "Stop pending retries on cancellation." },
                ],
            },
        }),
        tool({
            tool: "webFetch",
            path: url,
            webFetch: {
                schemaVersion: 1,
                status: "completed",
                source: { id: "browser", label: "Browser Web Fetch", execution: "dline" },
                url,
                statusCode: 200,
                content: "## Retry\nStop when cancelled.\n\n## Backoff\nIncrease the interval between retries.",
            },
        }),
        tool({ tool: "webFetch", path: url, webFetch: { schemaVersion: 1, status: "failed", url, error: "Timeout" } }),
        ...(new URLSearchParams(window.location.search).get("web") === "long" ? longWebRequests() : []),
        tool({
            tool: "codeExecution",
            codeExecution: {
                schemaVersion: 1,
                status: "running",
                source: { id: "preview", label: "Sandbox", execution: "hosted" },
                operation: { type: "code", code: "print(report)" },
            },
        }),
        tool({
            tool: "codeExecution",
            codeExecution: {
                schemaVersion: 1,
                status: "failed",
                operation: { type: "code", code: "print(missing)" },
                output: {
                    chunks: [
                        { stream: "stdout", text: "Loading settings…\nValidating input…" },
                        { stream: "stderr", text: "NameError: missing" },
                        { stream: "stdout", text: "Cleanup complete." },
                    ],
                    returnCode: 1,
                },
                error: "NameError",
            },
        }),
        tool({
            tool: "codeExecution",
            codeExecution: {
                schemaVersion: 1,
                status: "completed",
                operation: { type: "code", code: "print(1+2)" },
                output: { stdout: "3", returnCode: 0 },
            },
        }),
    ],
    "生图 · generate_image": [
        tool({ tool: "generateImage", imageGeneration: { ...image, status: "preview", previews: [preview] } }),
        tool({
            tool: "generateImage",
            imageGeneration: { ...image, requestId: "done", status: "completed", artifacts: [artifact] },
        }),
        tool({
            tool: "generateImage",
            imageGeneration: { ...image, requestId: "failed", status: "failed", error: { message: "Timeout" } },
        }),
    ],
    "图片、视频与 HTML · preview": [
        savedPreview("山峰与日落", screenshot, "png", "images/sunset.png"),
        savedPreview(
            "日落轨迹 SVG",
            `<svg viewBox="0 0 320 160"><rect width="320" height="160" fill="#426582"/><circle cx="160" cy="38" r="22" fill="#ffd78b"><animate attributeName="cy" values="38;138;38" dur="5s" repeatCount="indefinite"/></circle><path d="M0 145L85 77L190 142L260 105L320 143V160H0Z" fill="#1d3546"/></svg>`,
            "svg",
        ),
        savedPreview("日落倒影", clip, "webm"),
        tool({ tool: "uiPreview", uiPreview: { videoError: "path_missing", path: "media/sunset.mp4" } }),
        savedPreview(
            "山景明信片",
            `<style>main{display:grid;place-content:center;min-height:100vh;background:#253d51;color:#ffeac4;text-align:center;font:18px system-ui}img{width:min(320px,85vw)}</style><main><img alt="山峰" src="${screenshot}"><p>日落时分 · 山景明信片</p></main>`,
        ),
    ],
    "清单 · focus_chain / change_todo_list": [
        tool({ tool: "focusChainChanged", path: plan, content: task }),
        ask("change_todo_list", { plan, reason: task }),
    ],
    "进度 · working_respond / phase_report": [
        tool({ tool: "actModeRespond", content: "我会检查重试设置。" }),
        tool({ tool: "statusUpdate", content: "已验证取消逻辑。" }),
    ],
    [compactionCategory]: [
        tool({ tool: "summarizeTask", compactionStatus: "waiting" }, true),
        tool({ tool: "summarizeTask", compactionStatus: "preparing", compactionUnitKind: "summary_refit" }, true),
        tool({ tool: "summarizeTask", compactionStatus: "receiving", content: `## 当前任务\n${task}` }, true),
        tool(
            {
                tool: "summarizeTask",
                compactionStatus: "retrying",
                compactionFailureKind: "output_limit",
                retryAttempt: 1,
                maxRetryAttempts: 3,
                content: context,
            },
            true,
        ),
        tool({ tool: "summarizeTask", compactionStatus: "completed", content: summary }),
        // The chat only displays the latest failed attempt. Switch the fixture, not the history filter.
        new URLSearchParams(window.location.search).get("compaction") === "multiline"
            ? tool({
                  tool: "summarizeTask",
                  compactionStatus: "failed",
                  error: "请求超时。\n等待模型回复超过 30 秒，原对话已保留。",
              })
            : tool({ tool: "summarizeTask", compactionStatus: "failed", compactionFailureKind: "empty_response" }),
        ask("condense", context),
    ],
    "任务 · new_task": [ask("new_task", { task, context })],
    "并行任务 · spawn_task": [ask("spawn_task", { task, context, mode: "plan" })],
    "问题反馈 · report_bug": [
        ask("report_bug", { title: "连接超时", what_happened: "取消后仍在重试。", steps_to_reproduce: "连接时取消。" }),
    ],
    "计划 · make_plan": [ask("make_plan", { response: plan })],
    "问答 · qna_respond": [ask("qna_respond", { response: "连接会重试三次。" })],
    "报告 · generate_report": [ask("generate_report", { title: "回归检查", content: "## 结果\n取消后未重连。" })],
    "完成 · attempt_completion": [say("completion_result", "已验证连接恢复与取消。")],
    "追问 · ask_followup_question": [ask("followup", { question: "接下来检查哪一项？", options: ["超时", "取消"] })],
}

/** One chronological transcript with ordinary assistant text between groups of real tool messages. */
export function toolCardTranscript(): UiMessage[] {
    const rows = Object.entries(samples).flatMap(([label, messages]) => [request(), say("text", label), ...messages])
    rows.push(request(), say("text", "审批记录"), ...approvals)
    const start = Date.now() - 140_000
    const times = new Map(rows.map((row, index) => [row.ts, start + index * 100]))
    return rows.map((row) => {
        const next = { ...row, ts: times.get(row.ts)! }
        if (row.checkpointSource?.kind === "pre_edit") {
            next.checkpointSource = { ...row.checkpointSource, toolTs: times.get(row.checkpointSource.toolTs)! }
        }
        if ((row.say === "mcp_server_response" || row.say === "mcp_server_request_started") && row.text) {
            const payload = JSON.parse(row.text)
            next.text = JSON.stringify({ ...payload, requestTs: times.get(payload.requestTs) })
        }
        return next
    })
}

export const approvals = [
    ask("tool", { tool: "genericTool", path: "sample" }),
    ask("tool", { tool: "webFetch", path: url }),
    ask("tool", { tool: "webSearch", path: "session retry" }),
    { ...ask("command", "npm run check"), command: "npm run check", commandWorkingDirectory: "workspace/app" },
    ask("browser_action_launch", url),
    ask("use_mcp_server", { type: "use_mcp_tool", serverName: "workspace", toolName: "health", arguments: "{}" }),
    ask("tool", { tool: "generateImage", imageGeneration: { ...image, status: "awaiting_approval" } }),
    ask("tool", {
        tool: "filesystemOperation",
        filesystemOperation: {
            operation: "delete",
            entryKind: "file",
            source: "src/unused.ts",
            status: "pending",
            scope: "workspace",
            recursive: false,
            overwrite: false,
            destructive: true,
        },
    }),
]

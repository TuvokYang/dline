import { Readable, Writable } from "node:stream"
import { AGENT_METHODS, agent, CLIENT_METHODS, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk"

const cliArgs = process.argv.slice(2)

if (cliArgs.includes("--version")) {
    const version = process.env.FAKE_AGY_VERSION || "1.6.0"
    process.stdout.write(`agy ${version}\n`)
    process.exit(0)
}

if (cliArgs[0] === "usage") {
    const usageScenario = process.env.FAKE_AGY_SCENARIO || "normal"
    if (
        usageScenario === "auth_required_terminal" ||
        usageScenario === "auth_required_agent" ||
        usageScenario === "usage_error"
    ) {
        process.stderr.write("Authentication required\n")
        process.exit(1)
    }
    process.stdout.write(
        `${JSON.stringify({
            conversation_id: "",
            status: "SUCCESS",
            command: {
                name: "usage",
                data: {
                    groups: [
                        {
                            name: "Gemini Models",
                            buckets: [
                                {
                                    id: "gemini-weekly",
                                    name: "Weekly Limit Remaining",
                                    window: "weekly",
                                    remaining_fraction: 0.25,
                                    reset_time: "2026-12-08T12:17:22Z",
                                },
                                {
                                    id: "gemini-5h",
                                    name: "Five Hour Limit Remaining",
                                    window: "5h",
                                    remaining_fraction: 0.79,
                                    reset_time: "2026-12-02T18:40:24Z",
                                },
                            ],
                        },
                        {
                            name: "Claude and GPT models",
                            buckets: [
                                {
                                    id: "3p-weekly",
                                    name: "Weekly Limit Remaining",
                                    window: "weekly",
                                    remaining_fraction: 0.99,
                                    reset_time: "2026-12-09T14:12:33Z",
                                },
                                {
                                    id: "3p-5h",
                                    name: "Five Hour Limit Remaining",
                                    window: "5h",
                                    remaining_fraction: 0.985,
                                    reset_time: "2026-12-02T19:12:33Z",
                                },
                            ],
                        },
                    ],
                },
            },
        })}\n`,
    )
    process.exit(0)
}

const scenario = process.env.FAKE_AGY_SCENARIO || "normal"
let authenticated = scenario !== "auth_required_terminal" && scenario !== "auth_required_agent" && scenario !== "keyring_locked"
let activeModel = "gemini-2.5-pro"
let activeThoughtLevel = "medium"
const turnCounts = new Map()
const sessionSystemPrompts = new Map()
const pendingCancelResolvers = new Map()
let closedSessionCount = 0

function buildConfigOptions() {
    if (process.env.FAKE_AGY_AVAILABLE_MODELS === "1") {
        return [
            {
                type: "select",
                id: "model",
                name: "Model",
                category: "model",
                currentValue: "gemini-4-neon",
                options: [
                    { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                    { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
                    { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
                ],
            },
            {
                type: "select",
                id: "thought_level",
                name: "Thinking Level",
                category: "thought_level",
                currentValue: "high",
                options: [
                    { value: "low", name: "Low" },
                    { value: "medium", name: "Medium" },
                    { value: "high", name: "High" },
                    { value: "xhigh", name: "Extra" },
                ],
            },
        ]
    }
    return [
        {
            type: "select",
            id: "model",
            name: "Model",
            category: "model",
            currentValue: activeModel,
            options: [
                { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro", description: "Default pro model" },
                {
                    group: "fast",
                    name: "Fast Models",
                    options: [{ value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" }],
                },
            ],
        },
        {
            type: "select",
            id: "thought_level",
            name: "Thinking Level",
            category: "thought_level",
            currentValue: activeThoughtLevel,
            options: [
                { value: "none", name: "Off" },
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" },
            ],
        },
    ]
}

const server = agent({ name: "fake-agy-acp" })
    .onRequest(AGENT_METHODS.initialize, async () => {
        const authMethods =
            scenario === "auth_required_agent"
                ? [{ id: "google-oauth", name: "Google Account" }]
                : [{ id: "terminal-login", name: "Google Terminal Login", type: "terminal", args: ["--login"] }]

        return {
            protocolVersion: PROTOCOL_VERSION,
            agentInfo: { name: "fake-agy", version: process.env.FAKE_AGY_VERSION || "1.6.0" },
            agentCapabilities: {
                promptCapabilities: { image: true },
                sessionCapabilities: {},
                ...(process.env.FAKE_AGY_SYSTEM_PROMPT_APPEND === "1"
                    ? { _meta: { antigravity: { tier: true, systemPrompt: { append: true } } } }
                    : {}),
            },
            authMethods,
        }
    })
    .onRequest(AGENT_METHODS.authenticate, async ({ params }) => {
        if (scenario === "auth_required_agent" && params.methodId === "google-oauth") {
            authenticated = true
            return {}
        }
        throw RequestError.authRequired(undefined, "Terminal auth required")
    })
    .onRequest(AGENT_METHODS.logout, async () => {
        authenticated = false
        return {}
    })
    .onRequest(AGENT_METHODS.session_new, async ({ params }) => {
        if (scenario === "keyring_locked") {
            process.stderr.write("libsecret: Cannot autolaunch D-Bus without X11\n")
            throw RequestError.authRequired(undefined, "Keyring locked")
        }
        if (!authenticated) {
            throw RequestError.authRequired(undefined, "Authentication required")
        }
        const sessionId = `fake-session-${turnCounts.size + 1}`
        turnCounts.set(sessionId, 0)
        const appendMeta = params?._meta?.antigravity?.systemPrompt?.append
        if (typeof appendMeta === "string" && appendMeta.length > 0) {
            sessionSystemPrompts.set(sessionId, appendMeta)
        }
        return {
            sessionId,
            ...(process.env.FAKE_AGY_AVAILABLE_MODELS === "1"
                ? {
                      models: {
                          currentModelId: "gemini-4-neon-high",
                          availableModels: [
                              { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
                              { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
                              { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
                              { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
                              { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
                              { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
                              { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
                              { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
                          ],
                      },
                  }
                : {}),
            configOptions: buildConfigOptions(),
        }
    })
    .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => {
        if (params.configId === "model" && typeof params.value === "string") {
            activeModel = params.value
        }
        if (params.configId === "thought_level" && typeof params.value === "string") {
            activeThoughtLevel = params.value
        }
        return {
            configOptions: buildConfigOptions(),
        }
    })
    .onRequest(AGENT_METHODS.session_close, async () => {
        closedSessionCount += 1
        return {}
    })
    .onNotification(AGENT_METHODS.session_cancel, async ({ params }) => {
        if (scenario === "hang_on_cancel") {
            return
        }
        const resolveCancel = pendingCancelResolvers.get(params.sessionId)
        if (resolveCancel) {
            pendingCancelResolvers.delete(params.sessionId)
            resolveCancel()
        }
    })
    .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
        const sessionId = params.sessionId
        const turn = (turnCounts.get(sessionId) ?? 0) + 1
        turnCounts.set(sessionId, turn)

        if (scenario === "cancel_test" || scenario === "hang_on_cancel") {
            await client.notify(CLIENT_METHODS.session_update, {
                sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "partial-before-cancel" },
                },
            })
            await new Promise((resolve) => {
                pendingCancelResolvers.set(sessionId, resolve)
                setTimeout(resolve, 10_000).unref()
            })
            return { stopReason: "cancelled" }
        }

        if (scenario === "quota_warning") {
            await client.notify(CLIENT_METHODS.session_update, {
                sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    content: {
                        type: "text",
                        text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h11m26s.\n",
                    },
                },
            })
            return { stopReason: "end_turn" }
        }

        if (scenario === "permission_probe") {
            const rawToolCall = process.env.FAKE_PERMISSION_TOOL_CALL
                ? JSON.parse(process.env.FAKE_PERMISSION_TOOL_CALL)
                : { toolCallId: "tc-1", kind: "read", title: "Read file", rawInput: { path: "README.md" } }

            await client.notify(CLIENT_METHODS.session_update, {
                sessionId,
                update: {
                    sessionUpdate: "tool_call",
                    toolCallId: rawToolCall.toolCallId || "tc-1",
                    title: rawToolCall.title || "Tool call",
                    kind: rawToolCall.kind || "read",
                    status: "in_progress",
                },
            })

            const permResponse = await client.request(CLIENT_METHODS.session_request_permission, {
                sessionId,
                toolCall: rawToolCall,
                options: [
                    { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                    { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
                    { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
                ],
            })

            await client.notify(CLIENT_METHODS.session_update, {
                sessionId,
                update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: rawToolCall.toolCallId || "tc-1",
                    status:
                        permResponse.outcome.outcome === "selected" && permResponse.outcome.optionId === "allow_once"
                            ? "completed"
                            : "failed",
                },
            })

            await client.notify(CLIENT_METHODS.session_update, {
                sessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: `PERMISSION_OUTCOME:${JSON.stringify(permResponse.outcome)}` },
                },
            })

            return {
                stopReason: "end_turn",
                ...(process.env.FAKE_AGY_OMIT_PROMPT_USAGE === "1"
                    ? {}
                    : {
                          usage: {
                              inputTokens: 90,
                              outputTokens: 30,
                              cachedReadTokens: 60,
                              cachedWriteTokens: 10,
                              thoughtTokens: 18,
                              totalTokens: 190,
                          },
                      }),
            }
        }

        const textBlocks = (params.prompt || [])
            .map((block) => (block.type === "text" ? block.text : `[${block.type}]`))
            .join(" | ")

        await client.notify(CLIENT_METHODS.session_update, {
            sessionId,
            update: {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: `Thinking turn ${turn}` },
            },
        })

        const echoConfig = process.env.FAKE_AGY_ECHO_CONFIG === "1" ? ` [model=${activeModel};thought=${activeThoughtLevel}]` : ""
        const echoCwd = process.env.FAKE_AGY_ECHO_CWD === "1" ? ` [cwd=${process.cwd()}]` : ""
        const echoSysMeta =
            process.env.FAKE_AGY_ECHO_SYS_META === "1" ? ` [sysMeta=${sessionSystemPrompts.get(sessionId) ?? ""}]` : ""
        const echoClosed = process.env.FAKE_AGY_ECHO_CLOSED === "1" ? ` [closed=${closedSessionCount}]` : ""

        await client.notify(CLIENT_METHODS.session_update, {
            sessionId,
            update: {
                sessionUpdate: "agent_message_chunk",
                content: {
                    type: "text",
                    text:
                        scenario === "window_probe"
                            ? JSON.stringify({ pid: process.pid, threshold: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE })
                            : `Echo[model=${activeModel}|turn=${turn}|args=${cliArgs.join(",")}]${echoConfig}${echoCwd}${echoSysMeta}${echoClosed}: ${textBlocks}`,
                },
            },
        })

        if (scenario !== "upload_window_only" || turn === 1) {
            await client.notify(CLIENT_METHODS.session_update, {
                sessionId,
                update: { sessionUpdate: "usage_update", used: 120, size: 1000 },
            })
        }

        return {
            stopReason: "end_turn",
            ...(process.env.FAKE_AGY_OMIT_PROMPT_USAGE === "1"
                ? {}
                : {
                      usage:
                          turn === 1
                              ? {
                                    inputTokens: 100,
                                    outputTokens: 20,
                                    cachedReadTokens: 0,
                                    cachedWriteTokens: 0,
                                    thoughtTokens: 12,
                                    totalTokens: 120,
                                }
                              : {
                                    inputTokens: 40,
                                    outputTokens: 25,
                                    cachedReadTokens: 80,
                                    cachedWriteTokens: 0,
                                    thoughtTokens: 15,
                                    totalTokens: 145,
                                },
                  }),
        }
    })

const writable = Writable.toWeb(process.stdout)
const readable = Readable.toWeb(process.stdin)
const stream = ndJsonStream(writable, readable)
const connection = server.connect(stream)

await connection.closed
process.exit(0)

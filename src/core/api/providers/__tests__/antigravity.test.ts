import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
    ANTIGRAVITY_PROVIDER_AGENT_CONTENT,
    disposeAllAntigravityAcpProcesses,
    evictAntigravityAcpProcessesUnder,
} from "@integrations/antigravity-acp"
import { ApiFormat } from "@shared/proto/dline/models/metadata"
import { ApiProfile } from "@shared/proto/dline/profile"
import { AntigravityExecutionMode, AntigravityProviderConfig } from "@shared/proto/dline/provider/antigravity"
import { flatMeteredPricing } from "@shared/providers/pricing-shape"
import { afterEach, describe, expect, it } from "vitest"
import { AntigravityHandler, MAX_ACP_PROMPT_TEXT_BYTES, partitionAcpPromptBlocks } from "../antigravity"

const FAKE_SERVER_PATH = path.resolve(
    __dirname,
    "../../../../integrations/antigravity-acp/__tests__/fixtures/fake-acp-server.mjs",
)

function buildProfile(overrides: Partial<ApiProfile> = {}, configOverrides: Partial<AntigravityProviderConfig> = {}): ApiProfile {
    return ApiProfile.create({
        id: "ag-profile-1",
        name: "antigravity:gemini-2.5-pro",
        provider: "antigravity",
        modelId: "gemini-2.5-pro",
        usedFor: ["act", "plan", "subagents"],
        enabled: true,
        antigravity: AntigravityProviderConfig.create({
            executionMode: AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_PROVIDER,
            binaryPath: FAKE_SERVER_PATH,
            ...configOverrides,
        }),
        ...overrides,
    })
}

async function collectChunks(iterable: AsyncIterable<unknown>): Promise<Array<Record<string, unknown>>> {
    const out: Array<Record<string, unknown>> = []
    for await (const chunk of iterable) {
        out.push(chunk as Record<string, unknown>)
    }
    return out
}

describe("AntigravityHandler (Mode A)", () => {
    const savedEnv = { ...process.env }

    afterEach(async () => {
        process.env = { ...savedEnv }
        await disposeAllAntigravityAcpProcesses()
    })

    it("streams reasoning, delta continuity across turns, and full replay on history rewrite", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"

        const handler = new AntigravityHandler({
            profile: buildProfile(),
            mode: "act",
            ulid: "task-stream-test",
        })

        expect(handler.getModel().id).toBe("gemini-2.5-pro")
        // Turn 1: full initial prompt + system instructions + selected model
        const turn1Chunks = await collectChunks(handler.createMessage("SYS_PROMPT", [{ role: "user", content: "Hello Turn 1" }]))
        const turn1Text = turn1Chunks
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(turn1Chunks.some((c) => c.type === "reasoning")).toBe(true)
        expect(turn1Text).toContain("turn=1")
        expect(turn1Text).toContain("[System Instructions]")
        expect(turn1Text).toContain("Hello Turn 1")

        // Turn 2: continuous append reuses the same ACP session and sends delta only
        const turn2Chunks = await collectChunks(
            handler.createMessage("SYS_PROMPT", [
                { role: "user", content: "Hello Turn 1" },
                { role: "assistant", content: turn1Text },
                { role: "user", content: "Followup Turn 2" },
            ]),
        )
        const turn2Text = turn2Chunks
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(turn2Text).toContain("turn=2")
        expect(turn2Text).toContain("Followup Turn 2")
        expect(turn2Text).not.toContain("Hello Turn 1")

        // Turn 3: altered prefix (compaction/rewind) opens a fresh session and replays full prompt
        const turn3Chunks = await collectChunks(
            handler.createMessage("SYS_PROMPT", [
                { role: "user", content: "Compacted Summary" },
                { role: "user", content: "Continue Turn 3" },
            ]),
        )
        const turn3Text = turn3Chunks
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(turn3Text).toContain("turn=1")
        expect(turn3Text).toContain("Compacted Summary")
        expect(turn3Text).toContain("Continue Turn 3")
    })

    it("rejects Plan/Act execution when profile is configured for Mode B (Delegated Subagent)", async () => {
        const handler = new AntigravityHandler({
            profile: buildProfile(
                { usedFor: ["subagents"] },
                { executionMode: AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT },
            ),
            mode: "plan",
        })

        await expect(collectChunks(handler.createMessage("SYS", [{ role: "user", content: "hi" }]))).rejects.toThrow(
            /Delegated Subagent/i,
        )
    })

    it("rejects any ACP tool permission request unconditionally in Mode A", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "permission_probe"
        process.env.FAKE_PERMISSION_TOOL_CALL = JSON.stringify({
            toolCallId: "tc-mode-a",
            kind: "read",
            title: "Read README",
            rawInput: { path: "README.md" },
        })

        const handler = new AntigravityHandler({
            profile: buildProfile(),
            mode: "act",
            ulid: "task-perm-reject",
        })

        const chunks = await collectChunks(handler.createMessage("SYS", [{ role: "user", content: "read" }]))
        const text = chunks
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(text).toContain('"optionId":"reject_once"')
        // This server returns a billable turn without a window notification.
        expect(chunks.find((chunk) => chunk.type === "usage")).toMatchObject({ windowTokens: null, cacheReadTokens: 60 })
    })

    it("cancels cleanly via session/cancel when aborted mid-turn", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "cancel_test"

        const handler = new AntigravityHandler({
            profile: buildProfile(),
            mode: "act",
            ulid: "task-cancel-test",
        })

        const received: Array<Record<string, unknown>> = []
        for await (const chunk of handler.createMessage("SYS", [{ role: "user", content: "wait" }])) {
            received.push(chunk as unknown as Record<string, unknown>)
            if (chunk.type === "text") {
                handler.abort()
            }
        }
        expect(received.some((c) => c.type === "text")).toBe(true)
    })

    it("evicts hung ACP subprocess via 2.5s kill fallback when session/cancel is ignored", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "hang_on_cancel"
        const handler = new AntigravityHandler({
            profile: buildProfile(),
            mode: "act",
            ulid: "task-hang-test",
        })
        const chunks: Array<Record<string, unknown>> = []
        await expect(
            (async () => {
                for await (const chunk of handler.createMessage("SYS", [{ role: "user", content: "hang" }])) {
                    chunks.push(chunk as unknown as Record<string, unknown>)
                    if (chunk.type === "text") {
                        handler.abort()
                    }
                }
            })(),
        ).rejects.toThrow()
        expect(chunks.some((c) => c.type === "text")).toBe(true)
    }, 10_000)

    it("preserves contextWindow, maxTokens, and pricing overrides in getModel() even when modelId is empty", () => {
        const customPricing = flatMeteredPricing(2.5, 10, 0.5, 0.25)
        const handler = new AntigravityHandler({
            profile: buildProfile(
                { modelId: "" },
                {
                    capabilities: { contextWindow: 256_000, maxTokens: 16_384 },
                    pricing: customPricing,
                },
            ),
            mode: "act",
        })

        expect(handler.getProviderId()).toBe("antigravity")
        expect(handler.getSelectedApiFormat()).toBe(ApiFormat.ACP)
        expect(handler.supportsAccountUsagePolling).toBe(true)
        const model = handler.getModel()
        expect(model.id).toBe("default")
        expect(model.info.apiFormats).toEqual([ApiFormat.ACP])
        expect(model.info.capabilities?.supportsTools).toBe(false)
        expect(model.info.capabilities?.contextWindow).toBe(256_000)
        expect(model.info.capabilities?.maxTokens).toBe(16_384)
        expect(model.info.pricing?.strategy?.flat?.prices).toMatchObject({
            inputPrice: 2.5,
            outputPrice: 10,
            cacheWritePrice: 0.5,
            cacheReadPrice: 0.25,
        })
    })

    it("uses the effective context window for ACP compaction and only reuses processes with the same threshold", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "window_probe"
        process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = "80%"
        const taskNamespace = "task-window-override"
        const launch = async (contextWindow: number, telemetryRole: "task" | "compaction") => {
            const handler = new AntigravityHandler({
                profile: buildProfile({}, { capabilities: { contextWindow, maxTokens: 16_384 } }),
                mode: "act",
                ulid: taskNamespace,
            })
            const chunks = await collectChunks(
                handler.createMessage("SYS", [{ role: "user", content: "Hello" }], undefined, { taskNamespace, telemetryRole }),
            )
            return JSON.parse(String(chunks.find((chunk) => chunk.type === "text")?.text)) as { pid: number; threshold: string }
        }

        const initial = await launch(600_000, "task")
        expect(initial.threshold).toBe("600000")
        expect(await launch(600_000, "compaction")).toEqual(initial)
        const changed = await launch(456_789, "task")
        expect(changed.threshold).toBe("456789")
        expect(changed.pid).not.toBe(initial.pid)
        expect(process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("80%")
    })

    it("applies antigravity.reasoning via thought_level setConfigOption and resets session when reasoning changes", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"
        process.env.FAKE_AGY_ECHO_CONFIG = "1"

        const taskUlid = "task-thought-level-test"
        const highProfile = buildProfile({}, { reasoning: { enableThinking: true, effort: "high" } })
        const highHandler = new AntigravityHandler({
            profile: highProfile,
            mode: "act",
            ulid: taskUlid,
        })

        const highChunks = await collectChunks(highHandler.createMessage("SYS", [{ role: "user", content: "Turn 1 high" }]))
        const highText = highChunks
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(highText).toContain("[model=gemini-2.5-pro;thought=high]")

        // Changing reasoning even with an append-only history must open a fresh session and apply the new thought_level
        const disabledHandler = new AntigravityHandler({
            profile: buildProfile({}, { reasoning: { enableThinking: false } }),
            mode: "act",
            ulid: taskUlid,
        })
        const offChunks = await collectChunks(
            disabledHandler.createMessage("SYS", [
                { role: "user", content: "Turn 1 high" },
                { role: "assistant", content: highText },
                { role: "user", content: "Turn 2 off" },
            ]),
        )
        const offText = offChunks
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(offText).toContain("turn=1")
        expect(offText).toContain("[model=gemini-2.5-pro;thought=none]")
    })

    it("isolates Mode A cwd, disables default customizations, applies dline-provider agent, and injects guardrail", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"
        process.env.FAKE_AGY_ECHO_CWD = "1"

        const handler = new AntigravityHandler({
            profile: buildProfile(),
            mode: "act",
            ulid: "task-isolated-mode-a",
        })

        const chunks = await collectChunks(handler.createMessage("DLINE_SYS_PROMPT", [{ role: "user", content: "Ping" }]))
        const text = chunks
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")

        expect(text).toContain("--disable-telemetry,--include-default-customizations=false,--agent,dline-provider")
        const cwdMatch = text.match(/\[cwd=([^\]]+)\]/)
        const spawnedCwd = cwdMatch?.[1] ?? ""
        expect(spawnedCwd.length).toBeGreaterThan(0)
        expect(path.resolve(spawnedCwd)).not.toBe(path.resolve(process.cwd()))
        expect(fs.existsSync(path.join(spawnedCwd, ".agents", "agents", "dline-provider.md"))).toBe(true)
        expect(text).toContain("[System Instructions]")
        expect(text).toContain("DLINE_SYS_PROMPT")
    })

    it("preserves explicit custom --agent override in Mode A while still disabling default customizations", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"
        process.env.FAKE_AGY_ECHO_CWD = "1"

        const handler = new AntigravityHandler({
            profile: buildProfile({}, { agentName: "my-custom-agent" }),
            mode: "act",
            ulid: "task-custom-agent-mode-a",
        })

        const chunks = await collectChunks(handler.createMessage("", [{ role: "user", content: "Ping" }]))
        const text = chunks
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")

        expect(text).toContain("--disable-telemetry,--include-default-customizations=false,--agent,my-custom-agent")
        expect(text).toContain(`[cwd=${process.cwd()}]`)
        expect(text).toContain("[System Instructions]")
    })

    it("delivers Mode A systemPrompt via session/new _meta without disk writes and resets session when systemPrompt changes", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"
        process.env.FAKE_AGY_ECHO_CWD = "1"
        process.env.FAKE_AGY_SYSTEM_PROMPT_APPEND = "1"
        process.env.FAKE_AGY_ECHO_SYS_META = "1"

        const handler = new AntigravityHandler({
            profile: buildProfile(),
            mode: "act",
            ulid: "task-meta-sys-prompt",
        })

        const turn1Text = (await collectChunks(handler.createMessage("SYS_META_V1", [{ role: "user", content: "Hello Meta" }])))
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")

        const cwdMatch = turn1Text.match(/\[cwd=([^\]]+)\]/)
        const spawnedCwd = cwdMatch?.[1] ?? ""
        expect(path.basename(spawnedCwd)).toBe("dline-antigravity-provider")
        const agentFile = fs.readFileSync(path.join(spawnedCwd, ".agents", "agents", "dline-provider.md"), "utf8")
        expect(agentFile).toBe(ANTIGRAVITY_PROVIDER_AGENT_CONTENT)
        expect(agentFile).not.toContain("SYS_META_V1")

        // System instructions travel via [sysMeta=...], leaving session/prompt body strictly for user messages
        expect(turn1Text).toContain("[sysMeta=[System Instructions]")
        expect(turn1Text).toContain("SYS_META_V1")
        const promptPart = turn1Text.split("]: ")[1] ?? ""
        expect(promptPart).toContain("Hello Meta")
        expect(promptPart).not.toContain("SYS_META_V1")
        expect(promptPart).not.toContain("[System Instructions]")

        // Turn 2 with same systemPrompt preserves delta turn continuity
        const turn2Text = (
            await collectChunks(
                handler.createMessage("SYS_META_V1", [
                    { role: "user", content: "Hello Meta" },
                    { role: "assistant", content: turn1Text },
                    { role: "user", content: "Followup Meta" },
                ]),
            )
        )
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(turn2Text).toContain("turn=2")
        expect(turn2Text).toContain("Followup Meta")

        // Changing systemPrompt opens a fresh session with the new systemPromptAppend
        const turn3Text = (
            await collectChunks(
                handler.createMessage("SYS_META_V2", [
                    { role: "user", content: "Hello Meta" },
                    { role: "assistant", content: turn1Text },
                    { role: "user", content: "Turn after system refresh" },
                ]),
            )
        )
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(turn3Text).toContain("turn=1")
        expect(turn3Text).toContain("SYS_META_V2")
    })

    it("partitions oversized ACP prompts cleanly across UTF-8, surrogate pairs, and images", () => {
        const small = [{ type: "text" as const, text: "short prompt" }]
        expect(partitionAcpPromptBlocks(small, 1024)).toEqual([small])

        // Multi-byte CJK + emoji surrogate pairs across batch boundaries
        const unit = "中文测试🚀"
        const repeated = unit.repeat(2500) // ~25 KB UTF-8
        const imageBlock = { type: "image" as const, data: "AQID", mimeType: "image/png" }
        const batches = partitionAcpPromptBlocks(
            [{ type: "text", text: repeated }, imageBlock, { type: "text", text: "TAIL_MARKER" }],
            10_000,
        )

        expect(batches.length).toBeGreaterThan(2)
        for (const batch of batches) {
            const batchTextBytes = batch.reduce(
                (sum, block) => sum + (block.type === "text" ? Buffer.byteLength(block.text, "utf8") : 0),
                0,
            )
            expect(batchTextBytes).toBeLessThanOrEqual(10_000)
            for (const block of batch) {
                if (block.type === "text") {
                    // Valid UTF-16/UTF-8 round-trip means no split surrogate pairs
                    expect(Buffer.from(block.text, "utf8").toString("utf8")).toBe(block.text)
                }
            }
        }
        expect(batches[0]?.[0]).toMatchObject({
            type: "text",
            text: expect.stringContaining(`Host Context Part 1/${batches.length}`),
        })
        expect(batches.at(-1)?.[0]).toMatchObject({
            type: "text",
            text: expect.stringContaining(`Host Context Part ${batches.length}/${batches.length} — final part`),
        })
        expect(batches.some((b) => b.some((block) => block.type === "image" && block.data === "AQID"))).toBe(true)
        const reconstructedBody = batches
            .flatMap((b) => b.slice(1))
            .filter((b): b is { type: "text"; text: string } => b.type === "text")
            .map((b) => b.text)
            .join("")
        expect(reconstructedBody).toBe(`${repeated}TAIL_MARKER`)
    })

    it("splits oversized Mode A prompts into sequential seed calls and streams only the final response", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"
        process.env.FAKE_AGY_SYSTEM_PROMPT_APPEND = "1"

        const handler = new AntigravityHandler({
            profile: buildProfile(),
            mode: "act",
            ulid: "task-oversized-prompt",
        })

        const hugePrefix = `${"CHUNK_BODY_LINE\n".repeat(12_000)}` // ~192 KB > MAX_ACP_PROMPT_TEXT_BYTES
        expect(Buffer.byteLength(hugePrefix, "utf8")).toBeGreaterThan(MAX_ACP_PROMPT_TEXT_BYTES)

        const chunks = await collectChunks(
            handler.createMessage("SYS_HUGE_TEST", [{ role: "user", content: `${hugePrefix}FINAL_USER_QUESTION` }]),
        )
        const streamedText = chunks
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        const streamedReasoning = chunks
            .filter((c) => c.type === "reasoning")
            .map((c) => String(c.reasoning))
            .join("")

        // Intermediate seed chunk (turn=1) must not leak into streamed text or reasoning
        expect(streamedText).toContain("turn=2")
        expect(streamedText).toContain("FINAL_USER_QUESTION")
        expect(streamedText).not.toContain("turn=1")
        expect(streamedReasoning).toContain("Thinking turn 2")
        expect(streamedReasoning).not.toContain("Thinking turn 1")
    })

    it("places dline-antigravity-provider inside the task directory when it exists and evicts it before folder removal", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"
        process.env.FAKE_AGY_ECHO_CWD = "1"
        const docsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dline-docs-test-"))
        process.env.DLINE_DOCS_DIR = docsRoot

        try {
            const taskDir = path.join(docsRoot, "tasks", "task-in-folder")
            fs.mkdirSync(taskDir, { recursive: true })

            const handler = new AntigravityHandler({
                profile: buildProfile(),
                mode: "act",
                ulid: "task-in-folder",
            })

            const taskText = (
                await collectChunks(
                    handler.createMessage("SYS_IN_TASK", [{ role: "user", content: "Ping" }], undefined, {
                        taskNamespace: "task-in-folder",
                    }),
                )
            )
                .filter((c) => c.type === "text")
                .map((c) => String(c.text))
                .join("")

            const expectedCwd = path.join(taskDir, "dline-antigravity-provider")
            const cwdMatch = taskText.match(/\[cwd=([^\]]+)\]/)
            expect(path.resolve(cwdMatch?.[1] ?? "")).toBe(path.resolve(expectedCwd))
            const agentContent = fs.readFileSync(path.join(expectedCwd, ".agents", "agents", "dline-provider.md"), "utf8")
            expect(agentContent).toBe(ANTIGRAVITY_PROVIDER_AGENT_CONTENT)
            expect(agentContent).not.toContain("SYS_IN_TASK")

            // Evicting by task directory shuts down the pooled child so removing the task folder succeeds
            await evictAntigravityAcpProcessesUnder(taskDir)
            fs.rmSync(taskDir, { recursive: true, force: true })
            expect(fs.existsSync(taskDir)).toBe(false)

            // Untasked requests must not create phantom directories under tasks/
            const untaskedText = (
                await collectChunks(
                    handler.createMessage("SYS_UNTASKED", [{ role: "user", content: "Untasked ping" }], undefined, {
                        taskNamespace: "untasked:ephemeral-1",
                    }),
                )
            )
                .filter((c) => c.type === "text")
                .map((c) => String(c.text))
                .join("")
            const untaskedCwd = untaskedText.match(/\[cwd=([^\]]+)\]/)?.[1] ?? ""
            expect(path.resolve(untaskedCwd)).toBe(path.resolve(path.join(os.tmpdir(), "dline-antigravity-provider")))
            expect(fs.existsSync(path.join(docsRoot, "tasks", "untasked:ephemeral-1"))).toBe(false)
        } finally {
            await disposeAllAntigravityAcpProcesses()
            fs.rmSync(docsRoot, { recursive: true, force: true })
        }
    })

    it("emits cache read/write, output, and thought tokens from PromptResponse.usage with usage_update fallback", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"

        const handler = new AntigravityHandler({
            profile: buildProfile(),
            mode: "act",
            ulid: "task-usage-parse",
        })

        const turn1Chunks = await collectChunks(handler.createMessage("SYS_USAGE", [{ role: "user", content: "Turn 1" }]))
        const turn1Text = turn1Chunks
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(turn1Chunks.find((c) => c.type === "usage")).toEqual({
            type: "usage",
            windowTokens: 120,
            inputTokens: 100,
            outputTokens: 20,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            thoughtsTokenCount: 12,
            stopReason: "end_turn",
        })

        const turn2Chunks = await collectChunks(
            handler.createMessage("SYS_USAGE", [
                { role: "user", content: "Turn 1" },
                { role: "assistant", content: turn1Text },
                { role: "user", content: "Turn 2" },
            ]),
        )
        expect(turn2Chunks.find((c) => c.type === "usage")).toEqual({
            type: "usage",
            windowTokens: 120,
            inputTokens: 40,
            outputTokens: 25,
            cacheReadTokens: 80,
            cacheWriteTokens: 0,
            thoughtsTokenCount: 15,
            stopReason: "end_turn",
        })

        await disposeAllAntigravityAcpProcesses()

        // Fallback to usage_update.used when an older/custom ACP server omits PromptResponse.usage
        process.env.FAKE_AGY_OMIT_PROMPT_USAGE = "1"
        const fallbackHandler = new AntigravityHandler({
            profile: buildProfile(),
            mode: "act",
            ulid: "task-usage-fallback",
        })
        const fallbackChunks = await collectChunks(
            fallbackHandler.createMessage("SYS_FALLBACK", [{ role: "user", content: "Fallback turn" }]),
        )
        expect(fallbackChunks.find((c) => c.type === "usage")).toEqual({
            type: "usage",
            windowTokens: 120,
            inputTokens: 120,
            outputTokens: 0,
            stopReason: "end_turn",
        })
    })

    it("reuses ACP sessions across rebuilt handlers while isolating subagent and ephemeral compaction roles", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"
        process.env.FAKE_AGY_ECHO_CLOSED = "1"

        const taskNamespace = "task-rebuild-continuity"
        const handler1 = new AntigravityHandler({
            profile: buildProfile(),
            mode: "act",
            ulid: "incarnation-1",
        })
        const turn1Text = (
            await collectChunks(
                handler1.createMessage("SYS_V1", [{ role: "user", content: "Msg 1" }], undefined, {
                    taskNamespace,
                    telemetryRole: "task",
                }),
            )
        )
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(turn1Text).toContain("turn=1")
        expect(turn1Text).toContain("[closed=0]")

        // Rebuilt handler for Turn 2 reuses the pooled ACP session and sends delta only
        const handler2 = new AntigravityHandler({
            profile: buildProfile(),
            mode: "act",
            ulid: "incarnation-1",
        })
        const turn2Text = (
            await collectChunks(
                handler2.createMessage(
                    "SYS_V1",
                    [
                        { role: "user", content: "Msg 1" },
                        { role: "assistant", content: turn1Text },
                        { role: "user", content: "Msg 2" },
                    ],
                    undefined,
                    { taskNamespace, telemetryRole: "task" },
                ),
            )
        )
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(turn2Text).toContain("turn=2")
        expect(turn2Text).toContain("Msg 2")
        expect(turn2Text).not.toContain("Msg 1")

        // Mode A subagent role with same taskNamespace uses an isolated session and preserves the task session
        const subagentHandler = new AntigravityHandler({
            profile: buildProfile(),
            mode: "act",
            ulid: "incarnation-1",
        })
        const subagentText = (
            await collectChunks(
                subagentHandler.createMessage("SUBAGENT_SYS", [{ role: "user", content: "Subagent task" }], undefined, {
                    taskNamespace,
                    telemetryRole: "subagent",
                    retryOwner: "subagent",
                }),
            )
        )
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(subagentText).toContain("turn=1")
        expect(subagentText).toContain("[closed=0]")

        // Ephemeral compaction request opens its own session, closes it on finish, and leaves the task session intact
        const compactionHandler = new AntigravityHandler({
            profile: buildProfile(),
            mode: "act",
            ulid: "incarnation-1",
        })
        const compactionText = (
            await collectChunks(
                compactionHandler.createMessage("COMPACT_SYS", [{ role: "user", content: "Summarize history" }], undefined, {
                    taskNamespace,
                    telemetryRole: "compaction",
                    generation: { maxOutputTokens: 1024, purpose: "compaction" },
                    retryOwner: "compaction",
                }),
            )
        )
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(compactionText).toContain("turn=1")

        // Next rebuilt task handler still reuses turn 3 on the original task session (closed count incremented by compaction only)
        const handler3 = new AntigravityHandler({
            profile: buildProfile(),
            mode: "act",
            ulid: "incarnation-1",
        })
        const turn3Text = (
            await collectChunks(
                handler3.createMessage(
                    "SYS_V1",
                    [
                        { role: "user", content: "Msg 1" },
                        { role: "assistant", content: turn1Text },
                        { role: "user", content: "Msg 2" },
                        { role: "assistant", content: turn2Text },
                        { role: "user", content: "Msg 3" },
                    ],
                    undefined,
                    { taskNamespace, telemetryRole: "task" },
                ),
            )
        )
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(turn3Text).toContain("turn=3")
        expect(turn3Text).toContain("[closed=1]")
        expect(turn3Text).toContain("Msg 3")
        expect(turn3Text).not.toContain("Msg 2")

        // When systemPrompt changes, rebuilt handler closes the previous task session and opens a fresh one
        const handler4 = new AntigravityHandler({
            profile: buildProfile(),
            mode: "act",
            ulid: "incarnation-1",
        })
        const turn4Text = (
            await collectChunks(
                handler4.createMessage(
                    "SYS_V2",
                    [
                        { role: "user", content: "Msg 1" },
                        { role: "assistant", content: turn1Text },
                        { role: "user", content: "Msg 2" },
                        { role: "assistant", content: turn2Text },
                        { role: "user", content: "Msg 3" },
                        { role: "assistant", content: turn3Text },
                        { role: "user", content: "Msg 4" },
                    ],
                    undefined,
                    { taskNamespace, telemetryRole: "task" },
                ),
            )
        )
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(turn4Text).toContain("turn=1")
        expect(turn4Text).toContain("[closed=2]")
    })

    it("distinguishes unavailable CLI prerequisites and sign-in from a transient usage probe error", async () => {
        const handler = new AntigravityHandler({ profile: buildProfile(), mode: "act" })
        const missing = new AntigravityHandler({
            profile: buildProfile({}, { binaryPath: `${FAKE_SERVER_PATH}.missing` }),
            mode: "act",
        })
        await expect(missing.getAccountUsage()).resolves.toMatchObject({ isAvailable: false })
        process.env.FAKE_AGY_VERSION = "1.5.4"
        await expect(handler.getAccountUsage()).resolves.toMatchObject({ isAvailable: false })
        process.env.FAKE_AGY_VERSION = "invalid"
        await expect(handler.getAccountUsage()).rejects.toThrow()
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "auth_required_terminal"
        await expect(handler.getAccountUsage()).resolves.toMatchObject({ isAvailable: false })
    }, 15_000)

    it("fetches model-scoped account quotas via agy usage --json and resolves model-accurate default effort levels", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"

        const geminiHandler = new AntigravityHandler({
            profile: buildProfile({ modelId: "gemini-4-neon" }),
            mode: "act",
        })
        const claudeHandler = new AntigravityHandler({
            profile: buildProfile({ modelId: "claude-opus-5-5" }),
            mode: "act",
        })
        const carbonHandler = new AntigravityHandler({
            profile: buildProfile({ modelId: "gemini-4-carbon" }),
            mode: "act",
        })
        const orchestratorFixedHandler = new AntigravityHandler({
            profile: buildProfile({
                modelId: "gemini-pro-orchestrator-neon",
                modelInfo: {
                    id: "gemini-pro-orchestrator-neon",
                    capabilities: { supportsReasoning: false, thinking: { supported: false, effortLevels: [] } },
                },
            }),
            mode: "act",
        })

        expect(geminiHandler.getModel().info.capabilities?.thinking?.effortLevels).toEqual(["low", "medium", "high", "xhigh"])
        expect(claudeHandler.getModel().info.capabilities?.thinking?.effortLevels).toEqual(["low", "medium", "high"])
        expect(carbonHandler.getModel().info.capabilities?.thinking?.effortLevels).toEqual(["low", "medium", "high"])
        expect(orchestratorFixedHandler.getModel().info.capabilities?.supportsReasoning).toBe(false)
        expect(orchestratorFixedHandler.getModel().info.capabilities?.thinking).toEqual({
            supported: false,
            effortLevels: [],
        })

        const geminiUsage = await geminiHandler.getAccountUsage()
        expect(geminiUsage?.quotas).toMatchObject([
            { type: "5hour", shortLabel: "5h", used: 21, limit: 100 },
            { type: "weekly", shortLabel: "week", used: 75, limit: 100 },
        ])

        const claudeUsage = await claudeHandler.getAccountUsage()
        expect(claudeUsage?.quotas).toMatchObject([
            { type: "5hour", shortLabel: "5h", used: 1.5, limit: 100 },
            { type: "weekly", shortLabel: "week", used: 1, limit: 100 },
        ])
    })

    it("calculates cost from custom Profile pricing on measured and fallback usage while omitting cost when unpriced", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"

        const pricedHandler = new AntigravityHandler({
            profile: buildProfile({
                modelId: "gemini-4-neon",
                modelInfo: {
                    id: "gemini-4-neon",
                    pricing: {
                        ...flatMeteredPricing(2, 10, 0, 0.25),
                        currency: "CNY",
                    },
                },
            }),
            mode: "act",
            ulid: "task-priced",
        })

        const measuredChunks = await collectChunks(
            pricedHandler.createMessage("SYS_PRICED", [{ role: "user", content: "Turn 1" }]),
        )
        const measuredUsage = measuredChunks.find((c) => c.type === "usage")
        expect(measuredUsage).toMatchObject({
            type: "usage",
            inputTokens: 100,
            outputTokens: 20,
            currency: "CNY",
        })
        expect(measuredUsage?.totalCost).toBeCloseTo(0.0004, 10)

        await disposeAllAntigravityAcpProcesses()

        process.env.FAKE_AGY_OMIT_PROMPT_USAGE = "1"
        const fallbackPricedHandler = new AntigravityHandler({
            profile: buildProfile({
                modelId: "gemini-4-neon",
                modelInfo: {
                    id: "gemini-4-neon",
                    pricing: {
                        ...flatMeteredPricing(2, 10),
                        currency: "USD",
                    },
                },
            }),
            mode: "act",
            ulid: "task-priced-fallback",
        })
        const fallbackChunks = await collectChunks(
            fallbackPricedHandler.createMessage("SYS_PRICED_FALLBACK", [{ role: "user", content: "Fallback turn" }]),
        )
        const fallbackUsage = fallbackChunks.find((c) => c.type === "usage")
        expect(fallbackUsage).toMatchObject({
            type: "usage",
            outputTokens: 0,
            currency: "USD",
        })
        expect(typeof fallbackUsage?.totalCost).toBe("number")
        expect(Number(fallbackUsage?.totalCost)).toBeGreaterThan(0)
    })

    it("tracks upload activity without carrying an upload's window measurement into the final batch", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "upload_window_only"

        const handler = new AntigravityHandler({
            profile: buildProfile({ modelId: "gemini-4-neon" }),
            mode: "act",
            ulid: "task-timeout-and-heartbeat",
        })
        expect(handler.resolveStreamIdleTimeoutMs(120_000)).toBe(300_000)
        expect(handler.resolveStreamIdleTimeoutMs(600_000)).toBe(600_000)

        let activitySignals = 0
        const bigText = "X".repeat(220_000)
        const chunks = await collectChunks(
            handler.createMessage("SYS_HEARTBEAT", [{ role: "user", content: bigText }], undefined, {
                taskNamespace: "task-timeout-and-heartbeat",
                telemetryRole: "task",
                onStreamActivity: () => {
                    activitySignals += 1
                },
            }),
        )
        const replyText = chunks
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(replyText).toContain("turn=3")
        expect(activitySignals).toBeGreaterThan(0)
        expect(chunks.filter((chunk) => chunk.type === "usage")).toMatchObject([{ windowTokens: null, cacheReadTokens: 80 }])
    })

    it("reuses the live task ACP session for matching-prefix compaction and closes it afterward", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"
        process.env.FAKE_AGY_ECHO_CLOSED = "1"

        const taskNamespace = "task-compaction-reuse"
        const profile = buildProfile({ modelId: "gemini-4-neon" })
        const systemPrompt = "SYS_COMPACTION_REUSE"
        const turn1Messages = [{ role: "user" as const, content: "First task request" }]

        const handler1 = new AntigravityHandler({ profile, mode: "act", ulid: taskNamespace })
        const turn1Text = (
            await collectChunks(
                handler1.createMessage(systemPrompt, turn1Messages, undefined, { taskNamespace, telemetryRole: "task" }),
            )
        )
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(turn1Text).toContain("turn=1")

        // Compaction extending the exact task prefix rides the existing task ACP session as turn=2.
        const compactionHandler = new AntigravityHandler({ profile, mode: "act", ulid: taskNamespace })
        const compactionText = (
            await collectChunks(
                compactionHandler.createMessage(
                    systemPrompt,
                    [
                        ...turn1Messages,
                        { role: "assistant", content: turn1Text },
                        { role: "user", content: "Summarize the conversation so far." },
                    ],
                    undefined,
                    { taskNamespace, telemetryRole: "compaction", retryOwner: "compaction" },
                ),
            )
        )
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(compactionText).toContain("turn=2")
        expect(compactionText).toContain("Summarize the conversation so far.")
        expect(compactionText).not.toContain("First task request")

        // After compaction rides the task session, the next task turn starts cleanly on a new session.
        const handler2 = new AntigravityHandler({ profile, mode: "act", ulid: taskNamespace })
        const nextTaskText = (
            await collectChunks(
                handler2.createMessage(systemPrompt, [{ role: "user", content: "Post-compaction summary" }], undefined, {
                    taskNamespace,
                    telemetryRole: "task",
                }),
            )
        )
            .filter((c) => c.type === "text")
            .map((c) => String(c.text))
            .join("")
        expect(nextTaskText).toContain("turn=1")
        expect(nextTaskText).toContain("[closed=1]")
    })
})

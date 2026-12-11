import path from "node:path"
import { disposeAllAntigravityAcpProcesses, fetchAntigravityUsage } from "@integrations/antigravity-acp"
import { ApiProfile } from "@shared/proto/dline/profile"
import { AntigravityExecutionMode, AntigravityProviderConfig } from "@shared/proto/dline/provider/antigravity"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { TaskConfig } from "../../types/TaskConfig"
import { AntigravityAcpSubagentRunner } from "../AntigravityAcpSubagentRunner"
import type { SubagentProgressUpdate } from "../SubagentExecutor"

vi.mock("@integrations/antigravity-acp", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@integrations/antigravity-acp")>()
    return { ...actual, fetchAntigravityUsage: vi.fn() }
})

const FAKE_SERVER = path.resolve(__dirname, "../../../../../integrations/antigravity-acp/__tests__/fixtures/fake-acp-server.mjs")
const WARNING = "Individual quota reached"
const RESET_MS = 4_286_000

function usage(used: number) {
    return {
        currency: "USD",
        quotas: [
            {
                type: "5hour",
                label: "Gemini 5h",
                used,
                limit: 100,
                windowSeconds: 18_000,
                resetAt: new Date(Date.now() + RESET_MS).toISOString(),
            },
        ],
    }
}

async function run() {
    vi.stubEnv("FAKE_AGY_VERSION", "1.6.0")
    vi.stubEnv("FAKE_AGY_SCENARIO", "quota_warning")
    const profile = ApiProfile.create({
        name: "Gemini ACP",
        provider: "antigravity",
        modelId: "gemini-2.5-pro",
        antigravity: AntigravityProviderConfig.create({
            binaryPath: FAKE_SERVER,
            executionMode: AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT,
        }),
    })
    const runner = new AntigravityAcpSubagentRunner({ cwd: process.cwd() } as TaskConfig, profile)
    const progress: SubagentProgressUpdate[] = []
    const result = await runner.run("Review the fixture.", (update) => progress.push(update))
    return { result, progress }
}

describe("delegated ACP quota refusal", () => {
    afterEach(async () => {
        await disposeAllAntigravityAcpProcesses()
        vi.unstubAllEnvs()
        vi.mocked(fetchAntigravityUsage).mockReset()
    })

    it("keeps a confirmed quota refusal in the presentation outcome, not in streamed or final prose", async () => {
        vi.mocked(fetchAntigravityUsage).mockResolvedValue(usage(100))

        const { result, progress } = await run()

        expect(result).toMatchObject({
            status: "failed",
            retryable: false,
            usageLimit: { quotaType: "5hour", label: "Gemini 5h" },
        })
        expect(result.error).toBeUndefined()
        expect(result.result).toBeUndefined()
        expect(JSON.stringify({ result, progress })).not.toContain(WARNING)
        expect(progress.some((update) => update.event?.kind === "assistant_message")).toBe(false)
    })

    it("releases ordinary prose in order when the account reading disproves the warning", async () => {
        vi.mocked(fetchAntigravityUsage).mockResolvedValue(usage(40))

        const { result, progress } = await run()

        expect(result.status).toBe("completed")
        expect(result.result).toContain(WARNING)
        const emitted = progress.flatMap(({ event }) => (event?.kind === "assistant_message" ? [event.text] : [])).join("")
        expect(emitted.trim()).toBe(result.result)
    })
})

import path from "node:path"
import { disposeAllAntigravityAcpProcesses, fetchAntigravityUsage } from "@integrations/antigravity-acp"
import { ApiProfile } from "@shared/proto/dline/profile"
import { AntigravityExecutionMode, AntigravityProviderConfig } from "@shared/proto/dline/provider/antigravity"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AntigravityHandler } from "../antigravity"

vi.mock("@integrations/antigravity-acp", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@integrations/antigravity-acp")>()
    return { ...actual, fetchAntigravityUsage: vi.fn() }
})

const FAKE_SERVER_PATH = path.resolve(
    __dirname,
    "../../../../integrations/antigravity-acp/__tests__/fixtures/fake-acp-server.mjs",
)

const USAGE_RESET_MS = 4_286_000

function buildProfile(): ApiProfile {
    return ApiProfile.create({
        id: "ag-quota-profile",
        name: "antigravity:gemini-2.5-pro",
        provider: "antigravity",
        modelId: "gemini-2.5-pro",
        usedFor: ["act"],
        enabled: true,
        antigravity: AntigravityProviderConfig.create({
            executionMode: AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_PROVIDER,
            binaryPath: FAKE_SERVER_PATH,
        }),
    })
}

function usage(used: number) {
    return {
        currency: "USD",
        quotas: [
            {
                type: "5hour",
                label: "5h",
                used,
                limit: 100,
                windowSeconds: 18_000,
                resetAt: new Date(Date.now() + USAGE_RESET_MS).toISOString(),
            },
        ],
    }
}

/** Consume the handler's stream, returning what it emitted and how it ended. */
async function readTurn(handler: AntigravityHandler): Promise<{ texts: string[]; failure: unknown }> {
    const texts: string[] = []
    try {
        for await (const chunk of handler.createMessage("SYS", [{ role: "user", content: "Hello" }])) {
            if (chunk.type === "text") texts.push(chunk.text)
        }
        return { texts, failure: undefined }
    } catch (error) {
        return { texts, failure: error }
    }
}

describe("Antigravity quota warning in the ACP stream", () => {
    const savedEnv = { ...process.env }

    afterEach(async () => {
        process.env = { ...savedEnv }
        vi.mocked(fetchAntigravityUsage).mockReset()
        await disposeAllAntigravityAcpProcesses()
    })

    it("fails with a structured quota error instead of emitting the warning as text", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "quota_warning"
        vi.mocked(fetchAntigravityUsage).mockResolvedValue(usage(100))

        const handler = new AntigravityHandler({ profile: buildProfile(), mode: "act", ulid: "quota-warning-test" })
        const { texts, failure } = await readTurn(handler)

        expect(texts).toEqual([])
        expect(failure).toBeInstanceOf(Error)
        expect((failure as Error).message).not.toContain("Individual quota reached")
        // The provider's error boundary wraps the failure; the quota it carries
        // must survive that boundary as structured data.
        expect(await handler.recognizeUsageLimit(failure)).toMatchObject({
            quotaType: "5hour",
            label: "5h",
            windowSeconds: 18_000,
        })
    })

    it("reports a known ACP warning without replaying it when account usage is unavailable", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "quota_warning"
        vi.mocked(fetchAntigravityUsage).mockResolvedValue(undefined)

        const handler = new AntigravityHandler({ profile: buildProfile(), mode: "act", ulid: "quota-no-reading-test" })
        const { texts, failure } = await readTurn(handler)

        expect(texts).toEqual([])
        const limit = await handler.recognizeUsageLimit(failure)
        expect(limit?.label).toBe("Antigravity")
        expect(Date.parse(limit?.resetAt ?? "") - Date.now()).toBeGreaterThan(4_200_000)
        expect((failure as Error).message).not.toContain("Individual quota reached")
    })

    it("keeps the warning as ordinary output when usage does not confirm it", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "quota_warning"
        vi.mocked(fetchAntigravityUsage).mockResolvedValue(usage(40))

        const handler = new AntigravityHandler({ profile: buildProfile(), mode: "act", ulid: "quota-mismatch-test" })
        const { texts, failure } = await readTurn(handler)

        expect(failure).toBeUndefined()
        expect(texts.join("")).toContain("Individual quota reached")
    })

    it("detects a confirmed quota warning on an intermediate upload batch and stops immediately", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "quota_warning"
        vi.mocked(fetchAntigravityUsage).mockResolvedValue(usage(100))

        const handler = new AntigravityHandler({ profile: buildProfile(), mode: "act", ulid: "quota-multibatch-test" })
        const texts: string[] = []
        let failure: unknown
        try {
            for await (const chunk of handler.createMessage("SYS", [{ role: "user", content: "X".repeat(220_000) }])) {
                if (chunk.type === "text") texts.push(chunk.text)
            }
        } catch (error) {
            failure = error
        }

        expect(texts).toEqual([])
        expect(failure).toBeInstanceOf(Error)
        expect(await handler.recognizeUsageLimit(failure)).toMatchObject({
            quotaType: "5hour",
            label: "5h",
            windowSeconds: 18_000,
        })
        expect(vi.mocked(fetchAntigravityUsage)).toHaveBeenCalledTimes(1)
    })
})

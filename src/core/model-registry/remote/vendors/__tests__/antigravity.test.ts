import path from "node:path"
import { ApiFormat } from "@shared/proto/dline/models/metadata"
import { afterEach, describe, expect, it } from "vitest"
import { antigravityModelSource } from "../antigravity"

const FAKE_SERVER_PATH = path.resolve(process.cwd(), "src/integrations/antigravity-acp/__tests__/fixtures/fake-acp-server.mjs")

describe("antigravity remote model source", () => {
    const savedEnv = { ...process.env }

    afterEach(() => {
        process.env = { ...savedEnv }
    })

    it("discovers models with ApiFormat.ACP and XML-mode capabilities when signed in", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"

        const models = await antigravityModelSource.fetchModels({
            vendorCredentials: { binaryPath: FAKE_SERVER_PATH },
        })

        expect(Object.keys(models)).toEqual(["gemini-2.5-pro", "gemini-2.5-flash"])
        expect(models["gemini-2.5-pro"]).toMatchObject({
            id: "gemini-2.5-pro",
            name: "Gemini 2.5 Pro",
            apiFormats: [ApiFormat.ACP],
            capabilities: {
                supportsTools: false,
                supportsReasoning: true,
                contextWindow: 1_000_000,
                maxTokens: 65_536,
                thinking: {
                    supported: true,
                    mode: "effort",
                    effortLevels: ["low", "medium", "high"],
                    defaultEffort: "medium",
                    defaultEnabled: true,
                    canDisable: true,
                },
            },
        })
    })

    it("returns empty catalog cleanly when unauthenticated (-32000)", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "auth_required_terminal"

        const models = await antigravityModelSource.fetchModels({
            vendorCredentials: { binaryPath: FAKE_SERVER_PATH },
        })

        expect(models).toEqual({})
    })

    it("derives exact per-model effortLevels from availableModels without invalid minimal or max", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"
        process.env.FAKE_AGY_AVAILABLE_MODELS = "1"

        const models = await antigravityModelSource.fetchModels({
            vendorCredentials: { binaryPath: FAKE_SERVER_PATH },
        })

        expect(models["gemini-4-neon"]?.capabilities?.thinking).toEqual({
            supported: true,
            mode: "effort",
            effortLevels: ["low", "medium", "high", "xhigh"],
            defaultEnabled: true,
            defaultEffort: "high",
            canDisable: false,
        })
        expect(models["claude-opus-5-5"]?.capabilities?.thinking).toEqual({
            supported: true,
            mode: "effort",
            effortLevels: ["low", "medium", "high"],
            defaultEnabled: true,
            defaultEffort: "high",
            canDisable: false,
        })
        expect(models["gemini-pro-orchestrator-neon"]?.capabilities?.supportsReasoning).toBe(false)
        expect(models["gemini-pro-orchestrator-neon"]?.capabilities?.thinking).toEqual({
            supported: false,
            effortLevels: [],
        })
    })
})

import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { fetchAntigravityUsage, parseAntigravityUsageOutput } from "../index"

const FAKE_SERVER_PATH = path.resolve(__dirname, "fixtures/fake-acp-server.mjs")

const SAMPLE_USAGE_PAYLOAD = JSON.stringify({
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
                            remaining_fraction: 0.2527,
                            reset_time: "2026-12-08T12:17:22Z",
                        },
                        {
                            id: "gemini-5h",
                            name: "Five Hour Limit Remaining",
                            window: "5h",
                            remaining_fraction: 0.7854,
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
                            remaining_fraction: 0.9927,
                            reset_time: "2026-12-09T14:12:33Z",
                        },
                        {
                            id: "3p-5h",
                            name: "Five Hour Limit Remaining",
                            window: "5h",
                            remaining_fraction: 0.9853,
                            reset_time: "2026-12-02T19:12:33Z",
                        },
                    ],
                },
            ],
        },
    },
})

describe("antigravity usage parsing and CLI runner", () => {
    const savedEnv = { ...process.env }

    afterEach(() => {
        process.env = { ...savedEnv }
    })

    it("scopes quotas to the Gemini group for Gemini and Orchestrator models", () => {
        const parsed = parseAntigravityUsageOutput(SAMPLE_USAGE_PAYLOAD, "gemini-4-neon")
        expect(parsed).toMatchObject({
            currency: "",
            isAvailable: true,
            allowed: true,
            limitReached: false,
            quotas: [
                {
                    type: "5hour",
                    label: "Gemini 5h",
                    shortLabel: "5h",
                    used: 21.46,
                    limit: 100,
                    resetAt: "2026-12-02T18:40:24Z",
                },
                {
                    type: "weekly",
                    label: "Gemini Weekly",
                    shortLabel: "week",
                    used: 74.73,
                    limit: 100,
                    resetAt: "2026-12-08T12:17:22Z",
                },
            ],
        })
        expect(parseAntigravityUsageOutput(SAMPLE_USAGE_PAYLOAD, "gemini-pro-orchestrator-neon")?.quotas).toHaveLength(2)
    })

    it("scopes quotas to the Claude/GPT group for Claude models", () => {
        const parsed = parseAntigravityUsageOutput(SAMPLE_USAGE_PAYLOAD, "claude-opus-5-5")
        expect(parsed?.quotas).toMatchObject([
            {
                type: "5hour",
                label: "Claude/GPT 5h",
                shortLabel: "5h",
                used: 1.47,
                limit: 100,
                resetAt: "2026-12-02T19:12:33Z",
            },
            {
                type: "weekly",
                label: "Claude/GPT Weekly",
                shortLabel: "week",
                used: 0.73,
                limit: 100,
                resetAt: "2026-12-09T14:12:33Z",
            },
        ])
    })

    it("includes both groups with disambiguated short labels for default or unknown models", () => {
        for (const modelId of ["default", "", "custom-unknown-model"]) {
            const parsed = parseAntigravityUsageOutput(SAMPLE_USAGE_PAYLOAD, modelId)
            expect(parsed?.quotas?.map((q) => q.shortLabel)).toEqual(["Gemini 5h", "Gemini week", "Claude 5h", "Claude week"])
        }
    })

    it("marks limitReached when any quota bucket is exhausted and returns undefined on invalid output", () => {
        const exhausted = parseAntigravityUsageOutput(
            JSON.stringify({
                status: "SUCCESS",
                command: {
                    name: "usage",
                    data: {
                        groups: [
                            {
                                name: "Gemini Models",
                                buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0 }],
                            },
                        ],
                    },
                },
            }),
            "gemini-4-neon",
        )
        expect(exhausted).toMatchObject({
            isAvailable: true,
            allowed: false,
            limitReached: true,
            quotas: [{ type: "5hour", used: 100, limit: 100 }],
        })

        expect(parseAntigravityUsageOutput("not json")).toBeUndefined()
        expect(
            parseAntigravityUsageOutput(JSON.stringify({ status: "ERROR", command: { data: { groups: [] } } })),
        ).toBeUndefined()
        expect(
            parseAntigravityUsageOutput(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } })),
        ).toBeUndefined()
    })

    it("fetches usage from agy usage --json, returns undefined on non-zero exit, and honors AbortSignal", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"

        const geminiUsage = await fetchAntigravityUsage({
            binaryPath: FAKE_SERVER_PATH,
            modelId: "gemini-4-neon",
        })
        expect(geminiUsage?.quotas).toMatchObject([
            { type: "5hour", shortLabel: "5h", used: 21, limit: 100 },
            { type: "weekly", shortLabel: "week", used: 75, limit: 100 },
        ])

        process.env.FAKE_AGY_SCENARIO = "auth_required_terminal"
        const signedOutUsage = await fetchAntigravityUsage({
            binaryPath: FAKE_SERVER_PATH,
            modelId: "gemini-4-neon",
        })
        expect(signedOutUsage).toBeUndefined()

        const controller = new AbortController()
        controller.abort()
        await expect(
            fetchAntigravityUsage({
                binaryPath: FAKE_SERVER_PATH,
                modelId: "gemini-4-neon",
                signal: controller.signal,
            }),
        ).rejects.toMatchObject({ name: "AbortError" })
    })
})

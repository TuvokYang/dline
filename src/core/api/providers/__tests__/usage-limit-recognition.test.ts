import type { AccountUsageData, AccountUsageQuotaData } from "@shared/ExtensionMessage"
import { ApiProfile } from "@shared/proto/dline/profile"
import { describe, expect, it, vi } from "vitest"
import type { ApiHandlerContext } from "../../ApiHandler"
import { isQuotaWarningText, matchQuotaWarning, readQuotaResetMs } from "../../usage-limit"
import { ClaudeCodeHandler } from "../claude-code"
import { OpenAiCodexHandler } from "../openai-codex"
import { OpenCodeHandler } from "../opencode"

/** The frame agy 1.5.25 writes as assistant text when the 5-hour window ends. */
const AGY_WARNING =
    "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h11m26s.\n"

/** Observation time of the captured frame; only relative offsets matter here. */
const OBSERVED_AT = Date.parse("2026-12-07T07:31:09.000Z")

/** The reset the warning names, relative to the observation. */
const WARNING_RESET_MS = 4_286_000

function quota(overrides: Partial<AccountUsageQuotaData> = {}): AccountUsageQuotaData {
    return { type: "5hour", label: "5h", used: 100, limit: 100, ...overrides }
}

function usageOf(...quotas: AccountUsageQuotaData[]): AccountUsageData {
    return { currency: "USD", quotas }
}

function resetAt(offsetMs: number): string {
    return new Date(OBSERVED_AT + offsetMs).toISOString()
}

function profile(id: string, provider: string, modelId: string): ApiProfile {
    return ApiProfile.create({
        id,
        name: `${provider}:${modelId}`,
        provider,
        modelId,
        usedFor: ["act", "plan"],
        enabled: true,
    })
}

function context(provider: string, modelId: string): ApiHandlerContext {
    return { profile: profile(`${provider}-profile`, provider, modelId), mode: "act" }
}

describe("Antigravity quota warning recognition", () => {
    it("reads the captured frame as a warning stating its reset", () => {
        expect(isQuotaWarningText(AGY_WARNING)).toBe(true)
        expect(readQuotaResetMs(AGY_WARNING)).toBe(WARNING_RESET_MS)
    })

    it("keeps prose that mentions or quotes the warning as ordinary output", () => {
        expect(isQuotaWarningText("⚠ Individual quota reached. Please upgrade your subscription to increase your limits.")).toBe(
            false,
        )
        expect(isQuotaWarningText("The CLI prints ⚠ Individual quota reached when the window ends.")).toBe(false)
        expect(isQuotaWarningText("I will explain how the quota system works.")).toBe(false)
    })

    it("accepts the warning only when usage reports the same reset as exhausted", () => {
        const limit = matchQuotaWarning(
            AGY_WARNING,
            usageOf(quota({ resetAt: resetAt(WARNING_RESET_MS) })),
            OBSERVED_AT,
            OBSERVED_AT + 250,
        )

        expect(limit).toMatchObject({
            quotaType: "5hour",
            label: "5h",
            resetAt: resetAt(WARNING_RESET_MS),
        })
        expect(limit?.message).toBe(
            "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h11m26s.",
        )
    })

    it("rejects a reset that differs by more than the query interval", () => {
        const drifted = matchQuotaWarning(
            AGY_WARNING,
            usageOf(quota({ resetAt: resetAt(WARNING_RESET_MS + 120_000) })),
            OBSERVED_AT,
            OBSERVED_AT + 250,
        )
        const missingReset = matchQuotaWarning(
            AGY_WARNING,
            usageOf(quota({ resetAt: undefined })),
            OBSERVED_AT,
            OBSERVED_AT + 250,
        )

        expect(drifted).toBeUndefined()
        expect(missingReset).toBeUndefined()
    })

    it("rejects a matching reset whose window is not exhausted", () => {
        expect(
            matchQuotaWarning(
                AGY_WARNING,
                usageOf(quota({ used: 40, resetAt: resetAt(WARNING_RESET_MS) })),
                OBSERVED_AT,
                OBSERVED_AT + 250,
            ),
        ).toBeUndefined()
    })

    it("does not turn ordinary text into a limit even when usage is exhausted", () => {
        expect(
            matchQuotaWarning(
                "Here is how the five-hour window works.",
                usageOf(quota({ resetAt: resetAt(WARNING_RESET_MS) })),
                OBSERVED_AT,
                OBSERVED_AT + 250,
            ),
        ).toBeUndefined()
    })
})

describe("Claude Code subscription quota recognition", () => {
    it("reports an exhausted window behind a 429", async () => {
        const handler = new ClaudeCodeHandler(context("claude-code", "claude-sonnet-4-5"))
        vi.spyOn(handler, "getAccountUsage").mockResolvedValue(
            usageOf(quota({ resetAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() })),
        )

        const limit = await handler.recognizeUsageLimit(Object.assign(new Error("rate limited"), { status: 429 }))

        expect(limit?.quotaType).toBe("5hour")
        expect(limit?.message).toBe("rate limited")
    })

    it("leaves an ordinary throttle to the retry path", async () => {
        const handler = new ClaudeCodeHandler(context("claude-code", "claude-sonnet-4-5"))
        vi.spyOn(handler, "getAccountUsage").mockResolvedValue(usageOf(quota({ used: 40 })))

        expect(await handler.recognizeUsageLimit({ status: 429 })).toBeUndefined()
    })

    it("spends no usage query when the failure is not a rate limit", async () => {
        const handler = new ClaudeCodeHandler(context("claude-code", "claude-sonnet-4-5"))
        const usage = vi.spyOn(handler, "getAccountUsage")

        expect(await handler.recognizeUsageLimit({ status: 500 })).toBeUndefined()
        expect(usage).not.toHaveBeenCalled()
    })
})

describe("OpenAI Codex subscription quota recognition", () => {
    it("reports an exhausted window behind a 429", async () => {
        const handler = new OpenAiCodexHandler(context("openai-codex", "gpt-5-codex"))
        vi.spyOn(handler, "getAccountUsage").mockResolvedValue(
            usageOf(quota({ type: "weekly", label: "Weekly", resetAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() })),
        )

        const limit = await handler.recognizeUsageLimit({ status: 429, message: "usage limit reached" })

        expect(limit?.quotaType).toBe("weekly")
        expect(limit?.message).toBe("usage limit reached")
    })

    it("recognizes the quota error code even without a status", async () => {
        const handler = new OpenAiCodexHandler(context("openai-codex", "gpt-5-codex"))
        vi.spyOn(handler, "getAccountUsage").mockResolvedValue(
            usageOf(quota({ resetAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() })),
        )

        const limit = await handler.recognizeUsageLimit({ code: "insufficient_quota", message: "quota exhausted" })

        expect(limit?.quotaType).toBe("5hour")
    })

    it("leaves throttling and non-quota failures alone", async () => {
        const handler = new OpenAiCodexHandler(context("openai-codex", "gpt-5-codex"))
        const usage = vi.spyOn(handler, "getAccountUsage").mockResolvedValue(usageOf(quota({ used: 40 })))

        expect(await handler.recognizeUsageLimit({ status: 429 })).toBeUndefined()
        expect(await handler.recognizeUsageLimit({ status: 400, code: "invalid_request" })).toBeUndefined()
        expect(usage).toHaveBeenCalledTimes(1)
    })
})

describe("OpenCode subscription quota recognition", () => {
    it("reports the exhausted window behind a 429", async () => {
        const handler = new OpenCodeHandler(context("opencode", "opencode-go"))
        vi.spyOn(handler, "getAccountUsage").mockResolvedValue(
            usageOf(
                quota({
                    type: "monthly",
                    label: "Monthly",
                    windowSeconds: 30 * 24 * 60 * 60,
                    resetAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
                }),
            ),
        )

        const limit = await handler.recognizeUsageLimit({ status: 429, message: "monthly limit reached" })

        expect(limit?.quotaType).toBe("monthly")
        expect(limit?.message).toBe("monthly limit reached")
    })

    it("leaves a 429 alone when no window is exhausted", async () => {
        const handler = new OpenCodeHandler(context("opencode", "opencode-go"))
        vi.spyOn(handler, "getAccountUsage").mockResolvedValue(usageOf(quota({ used: 40 })))

        expect(await handler.recognizeUsageLimit({ status: 429 })).toBeUndefined()
    })

    it("spends no usage query on a non-429 failure", async () => {
        const handler = new OpenCodeHandler(context("opencode", "opencode-go"))
        const usage = vi.spyOn(handler, "getAccountUsage")

        expect(await handler.recognizeUsageLimit({ status: 503 })).toBeUndefined()
        expect(usage).not.toHaveBeenCalled()
    })
})

import { describe, expect, it } from "vitest"
import { cardText } from "../../executors/provider/service/ProviderRequestReport"

type RetryNotice = Parameters<typeof cardText>[0]

const QUOTA_NOTICE: RetryNotice = {
    attempt: 3,
    maxAttempts: 21,
    delayMs: 900_000,
    errorMessage: "Individual quota reached.",
    usageLimit: {
        quotaType: "5hour",
        label: "Antigravity 5h",
        resetAt: "2026-12-07T11:31:09.000Z",
        windowSeconds: 18_000,
        nextCheckAt: "2026-12-07T08:46:09.000Z",
        check: 3,
        maxChecks: 21,
        failed: false,
    },
}

describe("retry card payload", () => {
    it("keeps the ordinary retry card free of quota fields", () => {
        const parsed = JSON.parse(cardText({ attempt: 2, maxAttempts: 5, delayMs: 10_000, errorMessage: "connection reset" }))

        expect(parsed).toEqual({
            attempt: 2,
            maxAttempts: 5,
            delaySeconds: 10,
            errorMessage: "connection reset",
        })
    })

    it("carries the window, reset, next probe and check budget", () => {
        const parsed = JSON.parse(cardText(QUOTA_NOTICE))

        expect(parsed.usageLimit).toEqual(QUOTA_NOTICE.usageLimit)
        expect(parsed.delaySeconds).toBe(900)
    })

    it("marks the quota card stopped when the automatic checks end", () => {
        const parsed = JSON.parse(cardText(QUOTA_NOTICE, "failed"))

        expect(parsed.failed).toBe(true)
        expect(parsed.delaySeconds).toBe(0)
        expect(parsed.usageLimit.failed).toBe(true)
        expect(parsed.usageLimit.check).toBe(3)
    })

    it("keeps the quota card as the turn's record once the window was lifted", () => {
        const parsed = JSON.parse(cardText(QUOTA_NOTICE, "recovered"))

        expect(parsed.failed).toBeUndefined()
        expect(parsed.usageLimit.recovered).toBe(true)
        expect(parsed.usageLimit.failed).toBe(false)
        expect(parsed.usageLimit.check).toBe(3)
        // The provider's own words stay readable in the conversation.
        expect(parsed.errorMessage).toBe("Individual quota reached.")
    })
})

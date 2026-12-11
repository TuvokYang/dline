import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { formatUsageLimitDuration, parseUsageLimitPayload, type UsageLimitCardInfo, UsageLimitCardView } from "../UsageLimitCard"

const START = Date.parse("2026-12-07T07:31:09.000Z")

const INFO: UsageLimitCardInfo = {
    quotaType: "5hour",
    label: "Antigravity 5h",
    resetAt: new Date(START + 4_286_000).toISOString(),
    nextCheckAt: new Date(START + 900_000).toISOString(),
    check: 1,
    maxChecks: 20,
    failed: false,
    recovered: false,
}

function renderCard(overrides: Partial<UsageLimitCardInfo> = {}, now = START) {
    return render(
        <UiLanguageProvider language="en">
            <UsageLimitCardView now={now} payload={{ info: { ...INFO, ...overrides } }} />
        </UiLanguageProvider>,
    )
}

describe("formatUsageLimitDuration", () => {
    it("drops leading zero segments from a countdown", () => {
        expect(formatUsageLimitDuration(4_286_000)).toBe("1:11:26")
        expect(formatUsageLimitDuration(65_000)).toBe("1:05")
        expect(formatUsageLimitDuration(9_000)).toBe("9s")
    })

    it("keeps hours beyond one day in the same shape", () => {
        expect(formatUsageLimitDuration(72 * 3_600_000)).toBe("72:00:00")
    })

    it("never counts down below zero", () => {
        expect(formatUsageLimitDuration(-1_000)).toBe("0s")
    })
})

describe("parseUsageLimitPayload", () => {
    it("reads the retry payload a quota card needs", () => {
        const payload = parseUsageLimitPayload(JSON.stringify({ usageLimit: INFO, errorMessage: "quota reached" }))

        expect(payload).toEqual({ info: INFO, errorMessage: "quota reached" })
    })

    it("returns nothing for a payload that is not a quota", () => {
        expect(parseUsageLimitPayload(undefined)).toBeUndefined()
        expect(parseUsageLimitPayload("not json")).toBeUndefined()
        expect(parseUsageLimitPayload(JSON.stringify({ errorMessage: "ordinary failure" }))).toBeUndefined()
        expect(parseUsageLimitPayload(JSON.stringify({ usageLimit: { ...INFO, nextCheckAt: undefined } }))).toBeUndefined()
    })

    it("treats only a literal failed flag as a stopped card", () => {
        const stopped = parseUsageLimitPayload(JSON.stringify({ usageLimit: { ...INFO, failed: true } }))
        const unknown = parseUsageLimitPayload(JSON.stringify({ usageLimit: { ...INFO, failed: "yes" } }))

        expect(stopped?.info.failed).toBe(true)
        expect(unknown?.info.failed).toBe(false)
    })

    it("reads the settled state of a lifted window", () => {
        const lifted = parseUsageLimitPayload(JSON.stringify({ usageLimit: { ...INFO, recovered: true } }))

        expect(lifted?.info.recovered).toBe(true)
        expect(lifted?.info.failed).toBe(false)
    })
})

describe("UsageLimitCardView", () => {
    it("counts down to the reset and the next check", () => {
        renderCard()

        expect(screen.getByText("Antigravity 5h limit reached")).toBeTruthy()
        expect(screen.getByTestId("usage-limit-reset").textContent).toBe("Resets in 1:11:26")
        expect(screen.getByTestId("usage-limit-status").textContent).toBe("Next check in 15:00")
        expect(screen.getByTestId("usage-limit-checks").textContent).toBe("Rechecked 1 time")
    })

    it("states that the next check is running once it is due", () => {
        renderCard({ nextCheckAt: new Date(START).toISOString() })

        expect(screen.getByTestId("usage-limit-status").textContent).toBe("Checking whether the limit was lifted...")
    })

    it("says the provider stated no reset instead of inventing one", () => {
        renderCard({ resetAt: undefined })

        expect(screen.getByTestId("usage-limit-reset").textContent).toBe("The provider did not state a reset time")
    })

    it("shows a stopped card with its final recheck count", () => {
        renderCard({ failed: true, check: 20, maxChecks: 20 })

        expect(screen.getByTestId("usage-limit-status").textContent).toBe(
            "Still limited after the reset; automatic checks stopped",
        )
        expect(screen.getByTestId("usage-limit-checks").textContent).toBe("Rechecked 20 times")
    })

    it("keeps a lifted window as the turn's record instead of counting down again", () => {
        renderCard({ recovered: true })

        expect(screen.getByTestId("usage-limit-status").textContent).toBe("The limit was lifted and the request continued")
        expect(screen.getByTestId("usage-limit-checks").textContent).toBe("Rechecked 1 time")
    })
})

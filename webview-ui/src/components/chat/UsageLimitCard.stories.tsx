import type { Meta, StoryObj } from "@storybook/react-vite"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import { UsageLimitCardView, type UsageLimitPayload } from "./UsageLimitCard"

const NOW = Date.parse("2026-12-07T07:31:09.000Z")
const MINUTE = 60_000
const HOUR = 60 * MINUTE

const PROVIDER_MESSAGE = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h11m26s."

function payload(overrides: Partial<UsageLimitPayload["info"]> = {}): UsageLimitPayload {
    return {
        errorMessage: PROVIDER_MESSAGE,
        info: {
            quotaType: "5hour",
            label: "Antigravity 5h",
            resetAt: new Date(NOW + HOUR + 26 * MINUTE).toISOString(),
            windowSeconds: 18_000,
            nextCheckAt: new Date(NOW + 15 * MINUTE).toISOString(),
            check: 1,
            maxChecks: 20,
            failed: false,
            recovered: false,
            ...overrides,
        },
    }
}

function CardFixture({ value }: { value: UsageLimitPayload }) {
    return (
        <div className="w-[560px] p-4">
            <UsageLimitCardView now={NOW} payload={value} />
        </div>
    )
}

const meta = {
    title: "Chat/UsageLimitCard",
    component: CardFixture,
    decorators: [createStorybookDecorator({}, "p-6")],
} satisfies Meta<typeof CardFixture>

export default meta
type Story = StoryObj<typeof meta>

/** A 5-hour window just ran out: the reset countdown and the 15-minute recheck. */
export const FiveHourReached: Story = { args: { value: payload() } }

/** The reset is closer than the recheck, so the probe waits for the reset itself. */
export const FiveHourNearReset: Story = {
    args: {
        value: payload({
            resetAt: new Date(NOW + 8 * MINUTE).toISOString(),
            nextCheckAt: new Date(NOW + 8 * MINUTE).toISOString(),
        }),
    },
}

/** A weekly window counts only near its reset; three hours qualifies. */
export const WeeklyResettingSoon: Story = {
    args: {
        value: payload({
            quotaType: "weekly",
            label: "Claude week",
            resetAt: new Date(NOW + 3 * HOUR).toISOString(),
            windowSeconds: 604_800,
        }),
    },
}

/** A monthly window three and a half hours from reset shows the same card. */
export const MonthlyResettingSoon: Story = {
    args: {
        value: payload({
            quotaType: "monthly",
            label: "OpenCode month",
            resetAt: new Date(NOW + 3 * HOUR + 30 * MINUTE).toISOString(),
            windowSeconds: 2_592_000,
        }),
    },
}

/** Without an absolute reset the card still rechecks, and says why it cannot count down. */
export const ResetUnknown: Story = {
    args: {
        value: payload({
            resetAt: undefined,
            nextCheckAt: new Date(NOW + 15 * MINUTE).toISOString(),
        }),
    },
}

/** The probe is due: the card reports the check instead of a countdown. */
export const CheckingNow: Story = {
    args: {
        value: payload({
            nextCheckAt: new Date(NOW - 1_000).toISOString(),
            check: 2,
        }),
    },
}

/** The reset passed and the account is still limited, so the hold stopped. */
export const StoppedAfterReset: Story = {
    args: {
        value: payload({
            resetAt: new Date(NOW - MINUTE).toISOString(),
            nextCheckAt: new Date(NOW - MINUTE).toISOString(),
            check: 3,
            failed: true,
        }),
    },
}

/** The window was lifted and the request continued; the card stays as the record. */
export const LiftedAndContinued: Story = {
    args: {
        value: payload({
            resetAt: new Date(NOW - MINUTE).toISOString(),
            nextCheckAt: new Date(NOW - MINUTE).toISOString(),
            check: 2,
            recovered: true,
        }),
    },
}

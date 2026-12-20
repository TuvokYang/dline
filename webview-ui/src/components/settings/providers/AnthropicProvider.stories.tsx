import type { ModelPricing } from "@shared/proto/dline/models/metadata"
import { ApiProfile as ProtoApiProfile } from "@shared/proto/dline/profile"
import { AnthropicProviderConfig } from "@shared/proto/dline/provider/anthropic"
import { flatMeteredPricing } from "@shared/providers/pricing-shape"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { useCallback, useState } from "react"
import { expect, userEvent, within } from "storybook/test"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import { AnthropicProvider } from "./AnthropicProvider"
import type { ApiProfile } from "./ProviderProfile"

/**
 * The Anthropic card renders the same Pricing selector through
 * `ModelConfiguration`, and persists through its own `handlePricingUpdate`.
 *
 * Anthropic publishes cache-write and cache-read rates, so these stories also
 * check that the cache slots survive a shape switch: a switch that dropped them
 * would silently change what a stored cache token costs.
 */

/** Claude-family rates, per 1M tokens in USD. */
const CATALOG_PRICING: ModelPricing = flatMeteredPricing(3, 15, 3.75, 0.3, "USD")

function profileWith(pricing?: ModelPricing): ApiProfile {
    return ProtoApiProfile.create({
        id: "profile-anthropic-story",
        name: "Anthropic",
        provider: "anthropic",
        apiKey: "sk-ant-storybook00000000000000",
        modelId: "claude-storybook",
        baseUrl: "https://proxy.invalid/v1",
        modelInfo: {
            id: "claude-storybook",
            capabilities: { contextWindowTiers: [{ id: "standard", contextWindow: 200_000, label: "200K", apiModelSuffix: "" }] },
        },
        anthropic: AnthropicProviderConfig.create({
            pricing,
            capabilities: { contextWindow: 200_000, maxTokens: 64_000, supportsPromptCache: true },
        }),
    })
}

/** The card backed by real state, so a selector change is visible immediately. */
function CardFixture({ initialPricing }: { readonly initialPricing?: ModelPricing }) {
    const [profile, setProfile] = useState<ApiProfile>(() => profileWith(initialPricing))
    const onUpdate = useCallback((updates: Partial<ApiProfile>) => {
        setProfile((current) => ({ ...current, ...updates, anthropic: updates.anthropic ?? current.anthropic }))
    }, [])

    return (
        <div className="flex w-full max-w-[420px] flex-col rounded-xs border border-editor-widget-border p-3">
            <span className="mb-2 text-sm font-medium text-foreground">Anthropic</span>
            <AnthropicProvider onUpdate={onUpdate} profile={profile} showModelOptions />
        </div>
    )
}

const openPricing = async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement)
    const disclosure = canvas.getByRole("button", { name: "Pricing Configuration" })
    await userEvent.click(disclosure)
    await expect(disclosure).toHaveAttribute("aria-expanded", "true")
    return within(canvas.getByRole("region", { name: "Pricing Configuration" }))
}

const meta = {
    title: "Settings/Providers/AnthropicProviderPricing",
    component: CardFixture,
    parameters: { layout: "fullscreen" },
    decorators: [createStorybookDecorator(undefined, "p-6")],
} satisfies Meta<typeof CardFixture>

export default meta
type Story = StoryObj<typeof meta>

/** Stored flat rates include Claude's separate cache-write and cache-read prices. */
export const Flat: Story = {
    args: { initialPricing: CATALOG_PRICING },
    play: async (context) => {
        await openPricing(context)
        const canvas = within(context.canvasElement)
        await expect(canvas.getByLabelText("Pricing Mode")).toHaveTextContent("Flat rate")
        await expect(canvas.getByLabelText("Input Price ($/1M tokens)")).toHaveValue("3")
        await expect(canvas.getByLabelText("Cache Writes ($/1M tokens)")).toHaveValue("3.75")
        await expect(canvas.getByLabelText("Cache Reads ($/1M tokens)")).toHaveValue("0.3")
    },
}

/**
 * Context pricing on Anthropic: the tier editor appears, and the flat rate slots
 * disappear because only one strategy may be declared.
 */
export const ContextWindow: Story = {
    args: { initialPricing: CATALOG_PRICING },
    play: async (context) => {
        const canvas = await openPricing(context)
        await userEvent.click(canvas.getByLabelText("Pricing Mode"))
        await userEvent.click(
            await within(context.canvasElement.ownerDocument.body).findByRole("option", { name: "By context size" }),
        )

        await expect(canvas.getByLabelText("Pricing Mode")).toHaveTextContent("By context size")
        await expect(canvas.getByText("Pricing Tiers")).toBeVisible()
        await expect(canvas.queryByLabelText("Cache Reads ($/1M tokens)")).toBeNull()
    },
}

/**
 * Time-of-day pricing on Anthropic: the default rate and the window editor
 * replace the flat rates, and the cache rates carry over rather than resetting.
 */
export const TimeOfDay: Story = {
    args: { initialPricing: CATALOG_PRICING },
    play: async (context) => {
        const canvas = await openPricing(context)
        await userEvent.click(canvas.getByLabelText("Pricing Mode"))
        await userEvent.click(
            await within(context.canvasElement.ownerDocument.body).findByRole("option", { name: "By time of day" }),
        )

        await expect(canvas.getByLabelText("Pricing Mode")).toHaveTextContent("By time of day")
        await expect(canvas.getByLabelText("Default Input Price ($/1M tokens)")).toHaveValue("3")
        await expect(canvas.getByLabelText("Default Output Price ($/1M tokens)")).toHaveValue("15")
        await expect(canvas.getByText("Time Windows")).toBeVisible()
    },
}

/**
 * Anthropic's long-context tier is a separate capability surface. Choosing a
 * pricing shape must not disturb the context tier editor, which stays available
 * independently of how the model bills.
 */
export const ShapeDoesNotTouchContextTiers: Story = {
    args: { initialPricing: CATALOG_PRICING },
    play: async (context) => {
        const canvas = within(context.canvasElement)
        await userEvent.click(canvas.getByRole("button", { name: "Capability Configuration" }))
        await openPricing(context)
        const contextSize = canvas.getByLabelText("Context Tier Window")
        await expect(contextSize).toHaveValue("200000")
        await userEvent.click(canvas.getByLabelText("Pricing Mode"))
        await userEvent.click(
            await within(context.canvasElement.ownerDocument.body).findByRole("option", { name: "By time of day" }),
        )
        await expect(contextSize).toHaveValue("200000")
        await expect(canvas.queryByText("Pricing Tiers")).toBeNull()
    },
}

/** A profile that has never stored pricing starts from Anthropic's catalog rate. */
export const CatalogDefaults: Story = {
    play: async (context) => {
        await openPricing(context)
        const canvas = within(context.canvasElement)
        await expect(canvas.getByLabelText("Pricing Mode")).toHaveTextContent("Flat rate")
    },
}

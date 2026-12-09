import { expect, type Locator } from "@playwright/test"
import type { ModelPricing } from "@shared/proto/dline/models/metadata"

interface TierOverrides {
    customModelEnabled?: boolean
    capabilities?: { contextWindowTiers?: Array<{ id: string; contextWindow: number; label?: string }> }
    pricing?: Pick<ModelPricing, "currency" | "strategy">
    pricingTiersEnabled?: boolean
}

export function seedModelTiers(profile: { anthropic?: TierOverrides }): void {
    profile.anthropic = {
        ...profile.anthropic,
        customModelEnabled: true,
        capabilities: {
            contextWindowTiers: [
                { id: "standard", contextWindow: 200_000, label: "200K" },
                { id: "long", contextWindow: 1_000_000, label: "1M" },
            ],
        },
        pricing: {
            currency: "USD",
            strategy: {
                contextWindow: {
                    bands: [
                        { maxInputTokens: 200_000, prices: { inputPrice: 3, outputPrice: 15 } },
                        { prices: { inputPrice: 3, outputPrice: 15 } },
                    ],
                },
            },
        },
        pricingTiersEnabled: true,
    }
}

export async function removeModelTiers(card: Locator, readOverrides: () => Promise<TierOverrides | undefined>): Promise<void> {
    const contextRemoval = card.getByRole("button", { name: "Remove Context Tier", exact: true })
    await expect(contextRemoval).toHaveCount(2)
    await contextRemoval.first().click()
    await expect(contextRemoval).toHaveCount(1)
    await contextRemoval.first().click()
    await expect(contextRemoval).toHaveCount(0)

    const pricingRemoval = card.getByRole("button", { name: "Remove Pricing Tier", exact: true })
    await expect(pricingRemoval).toHaveCount(2)
    await pricingRemoval.first().click()
    await expect(pricingRemoval).toHaveCount(1)
    await expect(pricingRemoval).toBeDisabled()
    await expect
        .poll(async () => (await readOverrides())?.pricing?.strategy?.contextWindow?.bands)
        .toEqual([{ prices: { inputPrice: 3, outputPrice: 15 } }])
    // Reset clears the override instead of allowing a price schedule with no bands.
    await card.getByRole("button", { name: "Reset Pricing", exact: true }).click()
    await expect
        .poll(async () => removedTierState(await readOverrides()))
        .toEqual({
            context: [],
            pricing: undefined,
            pricingTiersEnabled: undefined,
        })
}

export async function expectRemovedTiers(card: Locator, stored: TierOverrides | undefined): Promise<void> {
    expect(removedTierState(stored)).toEqual({ context: [], pricing: undefined, pricingTiersEnabled: undefined })
    await expect(card.getByRole("button", { name: "Remove Context Tier" })).toHaveCount(0)
    await expect(card.getByRole("combobox", { name: "Pricing Mode", exact: true })).toHaveText("Flat rate")
    await expect(card.getByRole("button", { name: "Remove Pricing Tier" })).toHaveCount(0)
    await expect(card.getByRole("button", { name: "Add Context Tier" })).toBeVisible()
    await expect(card.getByRole("button", { name: "Add Pricing Tier" })).toHaveCount(0)
}

function removedTierState(stored: TierOverrides | undefined) {
    return {
        context: stored?.capabilities?.contextWindowTiers,
        pricing: stored?.pricing,
        pricingTiersEnabled: stored?.pricingTiersEnabled,
    }
}

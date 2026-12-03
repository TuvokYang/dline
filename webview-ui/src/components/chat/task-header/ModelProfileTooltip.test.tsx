import type { ApiProfile } from "@shared/proto/dline/profile"
import { resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { englishUiTranslator, translateUi } from "@/i18n/messages"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import {
    formatCompactTokens,
    type ModelProfileFacts,
    ModelProfileTooltip,
    modelProfileFactsText,
    resolveModelProfileFacts,
} from "./ModelProfileTooltip"

const t = englishUiTranslator

function facts(overrides: Partial<ModelProfileFacts> = {}): ModelProfileFacts {
    return { title: "Large Profile", modelId: "gpt-5-codex", provider: "openai", context: "128k", ...overrides }
}

/**
 * A Profile shaped the way the product stores one: identity on the Profile, and
 * capability/pricing declarations inside the provider-owned configuration.
 *
 * This is the real source of the BUGFIX-325 defect. The isolated OpenAI custom
 * Profile carries `contextWindow: 131_072` under `openai.capabilities` and
 * nothing at all in `modelInfo`, so a tooltip reading `profile.modelInfo` alone
 * reported "Not available" while the request used 131,072 tokens.
 */
function providerOwnedProfile(overrides: { capabilities?: Record<string, unknown>; modelInfo?: unknown } = {}): ApiProfile {
    return {
        id: "provider-owned",
        name: "Provider Owned",
        provider: "openai",
        modelId: "dline-e2e-model",
        usedFor: ["act", "plan"],
        enabled: true,
        modelInfo: overrides.modelInfo,
        openai: {
            apiFormat: 1,
            customModelEnabled: true,
            capabilities: overrides.capabilities ?? {
                contextWindow: 131_072,
                maxTokens: 8_192,
                supportsImages: true,
                supportsPromptCache: true,
                supportsReasoning: true,
            },
            pricing: { currency: "USD", strategy: { flat: { prices: { inputPrice: 1, outputPrice: 2 } } } },
        },
    } as unknown as ApiProfile
}

/** Resolve facts exactly as the product does for a Profile with a provider catalog. */
function resolveFromCatalog(profile: ApiProfile, title = "Profile") {
    const effective = resolveProfileModelInfo(profile, { models: {}, defaultModelId: "" })
    return resolveModelProfileFacts(profile, effective, title, t)
}

describe("formatCompactTokens", () => {
    it("formats a declared capacity compactly without changing its magnitude", () => {
        expect(formatCompactTokens(128_000)).toBe("128k")
        expect(formatCompactTokens(131_072)).toBe("131.1k")
        expect(formatCompactTokens(1_050_000)).toBe("1.05M")
        expect(formatCompactTokens(1_000_000)).toBe("1M")
        expect(formatCompactTokens(200_000)).toBe("200k")
        expect(formatCompactTokens(512)).toBe("512")
    })

    it("never promotes a sub-million capacity to a bare 1M", () => {
        expect(formatCompactTokens(999_950)).toBe("1M")
        expect(formatCompactTokens(999_949)).toBe("999.9k")
        expect(formatCompactTokens(131_072)).not.toBe("1M")
    })

    it("reports no value for a capacity the metadata never declared", () => {
        expect(formatCompactTokens(undefined)).toBeUndefined()
        expect(formatCompactTokens(0)).toBeUndefined()
        expect(formatCompactTokens(-1)).toBeUndefined()
        expect(formatCompactTokens(Number.NaN)).toBeUndefined()
    })
})

describe("resolveModelProfileFacts", () => {
    it("reads identity and limits from the effective ModelInfo", () => {
        const resolved = resolveModelProfileFacts(
            { modelId: "gpt-5-codex", provider: "openai" },
            { capabilities: { contextWindow: 131_072, supportsImages: true } } as never,
            "Large Profile",
            t,
        )

        expect(resolved).toMatchObject({
            title: "Large Profile",
            modelId: "gpt-5-codex",
            provider: "openai",
            context: "131.1k",
        })
        expect(resolved.capabilities?.supportsImages).toBe(true)
    })

    it("keeps the Profile name out of the model ID and reports unknown facts as absent", () => {
        const resolved = resolveModelProfileFacts({ modelId: "", provider: "" }, undefined, "Large Profile", t)

        expect(resolved.modelId).toBeUndefined()
        expect(resolved.provider).toBeUndefined()
        expect(resolved.context).toBeUndefined()
        expect(resolved.prices).toBeUndefined()
        expect(resolved.title).toBe("Large Profile")
    })

    it("never invents a context window for a model that declared none", () => {
        const resolved = resolveModelProfileFacts({ modelId: "m", provider: "p" }, { capabilities: {} } as never, "Profile", t)

        expect(resolved.context).toBeUndefined()
    })
})

describe("provider-owned metadata", () => {
    it("reports the context a provider configuration declares when the Profile declares none", () => {
        // The live defect: no profile.modelInfo at all, real limit on openai.capabilities.
        const resolved = resolveFromCatalog(providerOwnedProfile())

        expect(resolved.context).toBe("131.1k")
        expect(resolved.context).not.toBeUndefined()
        expect(resolved.capabilities?.supportsImages).toBe(true)
        expect(resolved.capabilities?.supportsReasoning).toBe(true)
    })

    it("keeps the declared flat prices from the provider configuration", () => {
        expect(resolveFromCatalog(providerOwnedProfile()).prices).toBe("In: $1/M | Out: $2/M")
    })

    it("shows a 1.05M long-context override as 1.05M, not 1M", () => {
        const resolved = resolveFromCatalog(providerOwnedProfile({ capabilities: { contextWindow: 1_050_000 } }))

        expect(resolved.context).toBe("1.05M")
    })

    it("shows a 128k override as 128k", () => {
        expect(resolveFromCatalog(providerOwnedProfile({ capabilities: { contextWindow: 128_000 } })).context).toBe("128k")
    })

    it("keeps a provider-owned override ahead of a conflicting Profile modelInfo context window", () => {
        // The resolver's documented precedence: provider overrides merge over the
        // selecting metadata, so the value the request uses is the override.
        const resolved = resolveFromCatalog(
            providerOwnedProfile({
                capabilities: { contextWindow: 1_050_000 },
                modelInfo: { id: "dline-e2e-model", capabilities: { contextWindow: 128_000 } },
            }),
        )

        expect(resolved.context).toBe("1.05M")
    })

    it("falls back to the catalog identity without ever using the Profile name as the ID", () => {
        // A Profile that selects no model of its own runs the catalog default, so
        // that default is the honest ID; the Profile's display name never is.
        const profile = { ...providerOwnedProfile(), modelId: "" } as ApiProfile
        const effective = resolveProfileModelInfo(profile, {
            models: { "catalog-default": { id: "catalog-default", capabilities: { contextWindow: 128_000 } } as never },
            defaultModelId: "catalog-default",
        })

        const resolved = resolveModelProfileFacts(profile, effective, "Provider Owned", t)

        expect(resolved.modelId).toBe("catalog-default")
        expect(resolved.modelId).not.toBe("Provider Owned")
        expect(resolved.title).toBe("Provider Owned")
        // The Profile's own provider declaration still governs the limit, so the
        // catalog identity never silently replaces a declared window.
        expect(resolved.context).toBe("131.1k")
    })

    it("still reports the Profile identity while the provider owns the limits", () => {
        const resolved = resolveFromCatalog(providerOwnedProfile())

        expect(resolved.modelId).toBe("dline-e2e-model")
        expect(resolved.provider).toBe("openai")
        expect(resolved.title).toBe("Profile")
    })

    it("reports unknown when neither the Profile nor its provider declares a context window", () => {
        const resolved = resolveFromCatalog(
            providerOwnedProfile({ capabilities: { supportsImages: true } as Record<string, unknown> }),
        )

        // The fixture still declares flat prices, so only the undeclared window is unknown.
        expect(resolved.context).toBeUndefined()
        expect(resolved.prices).toBe("In: $1/M | Out: $2/M")
    })
})

describe("ModelProfileTooltip", () => {
    it("labels the real model ID, provider and compact context in both languages", () => {
        const view = render(
            <UiLanguageProvider language="en">
                <ModelProfileTooltip facts={facts()} />
            </UiLanguageProvider>,
        )

        expect(screen.getByText("Model ID")).toBeInTheDocument()
        expect(screen.getByText("Provider")).toBeInTheDocument()
        expect(screen.getByText("Context")).toBeInTheDocument()
        expect(screen.getByText("gpt-5-codex")).toBeInTheDocument()
        expect(screen.getByText("openai")).toBeInTheDocument()
        expect(screen.getByText("128k")).toBeInTheDocument()
        expect(screen.queryByText(/个 token/)).not.toBeInTheDocument()

        view.rerender(
            <UiLanguageProvider language="zh-CN">
                <ModelProfileTooltip facts={facts()} />
            </UiLanguageProvider>,
        )

        expect(screen.getByText("模型 ID")).toBeInTheDocument()
        expect(screen.getByText("提供商")).toBeInTheDocument()
        expect(screen.getByText("上下文窗口")).toBeInTheDocument()
        expect(screen.getByText("gpt-5-codex")).toBeInTheDocument()
        expect(screen.queryByText("Model ID")).not.toBeInTheDocument()
    })

    it("renders a provider-owned 1.05M capacity from resolved facts in both languages", () => {
        const resolved = resolveFromCatalog(providerOwnedProfile({ capabilities: { contextWindow: 1_050_000 } }))
        const view = render(
            <UiLanguageProvider language="en">
                <ModelProfileTooltip facts={resolved} />
            </UiLanguageProvider>,
        )

        expect(screen.getByText("1.05M")).toBeInTheDocument()
        expect(screen.queryByText("Not available")).not.toBeInTheDocument()

        view.rerender(
            <UiLanguageProvider language="zh-CN">
                <ModelProfileTooltip facts={resolved} />
            </UiLanguageProvider>,
        )

        expect(screen.getByText("1.05M")).toBeInTheDocument()
        expect(screen.getByText("上下文窗口")).toBeInTheDocument()
    })

    it("shows whole model IDs with a breaking value so a narrow sidebar keeps them readable", () => {
        const longId = "anthropic/claude-sonnet-4-5-20250929-with-a-very-long-vendor-qualified-suffix"
        render(
            <UiLanguageProvider language="en">
                <ModelProfileTooltip facts={facts({ modelId: longId })} />
            </UiLanguageProvider>,
        )

        const modelId = screen.getByText(longId)
        expect(modelId.tagName).toBe("DD")
        expect(modelId.className).toContain("break-all")
        expect(modelId.className).toContain("min-w-0")
        expect(modelId.getAttribute("title")).toBeNull()
    })

    it("states an explicit unknown instead of a fabricated default", () => {
        render(
            <UiLanguageProvider language="en">
                <ModelProfileTooltip facts={facts({ modelId: undefined, provider: undefined, context: undefined })} />
            </UiLanguageProvider>,
        )

        expect(screen.getAllByText("Not available")).toHaveLength(3)
    })

    it("keeps the declared price line and capability labels", () => {
        render(
            <UiLanguageProvider language="en">
                <ModelProfileTooltip
                    facts={facts({
                        prices: "In: $1/M | Out: $2/M",
                        capabilities: { supportsImages: true, supportsReasoning: true } as never,
                    })}
                />
            </UiLanguageProvider>,
        )

        expect(screen.getByText("In: $1/M | Out: $2/M")).toBeInTheDocument()
        expect(screen.getByText("Image input: supported")).toBeInTheDocument()
        expect(screen.getByText("Reasoning: supported")).toBeInTheDocument()
    })
})

describe("modelProfileFactsText", () => {
    it("reports the same facts one per line for a native row title", () => {
        const lines = modelProfileFactsText(facts(), t).split("\n")

        expect(lines[0]).toBe("Large Profile")
        expect(lines[1]).toBe("Model ID: gpt-5-codex")
        expect(lines[2]).toBe("Provider: openai")
        expect(lines[3]).toBe("Context: 128k")
    })

    it("reports a provider-owned limit in the list row copy as well", () => {
        const lines = modelProfileFactsText(resolveFromCatalog(providerOwnedProfile(), "Provider Owned"), t).split("\n")

        expect(lines[3]).toBe("Context: 131.1k")
        expect(lines[4]).toBe("In: $1/M | Out: $2/M")
    })

    it("keeps the fallback copy of the active language", () => {
        const text = modelProfileFactsText(facts({ context: undefined }), (key, ...args) => translateUi("zh-CN", key, ...args))

        expect(text.split("\n")[3]).toBe("上下文窗口: 暂无信息")
    })
})

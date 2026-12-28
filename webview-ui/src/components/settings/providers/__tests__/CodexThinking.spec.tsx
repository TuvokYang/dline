import { AvailableModelsResponse, ProviderModelGroup } from "@shared/proto/dline/models"
import { ApiFormat } from "@shared/proto/dline/models/metadata"
import { ApiProfile } from "@shared/proto/dline/profile"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useEffect } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { ModelsServiceClient } from "@/services/grpc-client"
import { OpenAiCodexProvider } from "../OpenAiCodexProvider"

vi.mock("../OpenAiCodexOAuthControl", () => ({
    OpenAiCodexOAuthControl: ({ onAuthenticatedChange }: { onAuthenticatedChange?: (authenticated: boolean) => void }) => {
        useEffect(() => onAuthenticatedChange?.(true), [onAuthenticatedChange])
        return null
    },
}))

const modelId = "gpt-6.3-astra"

function profile(id: string, effort: string) {
    return ApiProfile.create({ id, provider: "openai-codex", modelId, openaiCodex: { reasoning: { effort } } })
}

describe("Codex Profile reasoning options", () => {
    afterEach(() => {
        vi.restoreAllMocks()
        Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView")
    })

    it("offers and restores Persistent from the selected account's model declaration only", async () => {
        Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() })
        const list = vi.spyOn(ModelsServiceClient, "getAvailableModels").mockImplementation(async ({ profileId }) => {
            const account = ProviderModelGroup.create({
                provider: "openai-codex",
                models: [
                    {
                        id: modelId,
                        apiFormats: [ApiFormat.OPENAI_RESPONSES],
                        capabilities: {
                            supportsReasoning: true,
                            thinking: {
                                supported: true,
                                mode: "effort",
                                effortLevels: ["high"],
                                persistentSupported: profileId === "a",
                            },
                        },
                    },
                ],
            })
            return AvailableModelsResponse.create({ providers: [account], status: { profileId, hasSnapshot: true } })
        })
        const update = vi.fn()
        const settings = (profileId: string, effort: string) => (
            <UiLanguageProvider language="en">
                <OpenAiCodexProvider onUpdate={update} profile={profile(profileId, effort)} showModelOptions />
            </UiLanguageProvider>
        )
        const { rerender } = render(settings("a", "high"))
        const mode = await screen.findByRole("combobox", { name: "Thinking Mode" })
        fireEvent.keyDown(mode, { key: "ArrowDown" })
        fireEvent.keyDown(await screen.findByRole("option", { name: "Persistent" }), { key: "Enter" })
        expect(update.mock.lastCall?.[0]).toMatchObject({ openaiCodex: { reasoning: { effort: "persistent" } } })
        expect(update.mock.lastCall?.[0].openaiCodex.reasoning.persistentDeadline).toBeUndefined()

        rerender(settings("a", "persistent"))
        expect((await screen.findByRole("combobox", { name: "Thinking Mode" })).textContent).toContain("Persistent")
        rerender(settings("b", "high"))
        await waitFor(() => expect(list.mock.lastCall?.[0].profileId).toBe("b"))
        expect(screen.queryByRole("combobox", { name: "Thinking Mode" })).toBeNull()
    })
})

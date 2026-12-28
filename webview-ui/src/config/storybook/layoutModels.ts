import { openAiModels } from "@shared/api"
import { AvailableModelsResponse } from "@shared/proto/dline/models"
import { ApiProfilesResponse } from "@shared/proto/dline/profile"
import { spyOn } from "storybook/test"
import { FileServiceClient, ModelsServiceClient } from "@/services/grpc-client"

/** One ordered response shared by the real settings, draft and active-task controls. */
export function openAiChoices(profileId: string, refreshed: boolean) {
    const extra = refreshed ? "refreshed-model" : "remote-unknown-model"
    return AvailableModelsResponse.create({
        status: { profileId, listedIds: [extra], hasSnapshot: true, stale: !refreshed },
        providers: [
            {
                provider: "openai",
                defaultModelId: "gpt-6.2-sol",
                models: [
                    openAiModels["gpt-6.2-astra"] ?? { id: "gpt-6.2-astra" },
                    openAiModels["gpt-6.2-sol"],
                    openAiModels["gpt-6.3-astra"],
                    { id: extra },
                ],
            },
        ],
    })
}

export function mockOpenAi() {
    return mockLayoutModels("gpt-pro-astra", "gpt-6.3-astra", "openai")
}

/** Local model responses for chat layout previews. */
export function mockLayoutModels(name = "Codex", modelId = "gpt-6.3-astra", provider = "openai-codex") {
    const profiles = spyOn(FileServiceClient, "getApiProfiles").mockResolvedValue(
        ApiProfilesResponse.create({
            profiles: [
                {
                    id: "layout-profile",
                    name,
                    provider,
                    modelId,
                    openaiCodex:
                        provider === "openai-codex"
                            ? { serviceTier: "auto", serviceTierEnabled: true, reasoning: { effort: "high" } }
                            : undefined,
                    modelInfo: {
                        id: modelId,
                        capabilities: {
                            contextWindow: 200_000,
                            supportsReasoning: true,
                            thinking: {
                                supported: true,
                                mode: "effort",
                                effortLevels: ["low", "medium", "high", "xhigh"],
                                defaultEffort: "high",
                            },
                        },
                    },
                    enabled: true,
                    usedFor: ["act", "plan"],
                },
            ],
        }),
    )
    let refreshed = false
    const read = spyOn(ModelsServiceClient, "getAvailableModels").mockImplementation(async ({ profileId }) => {
        if (profileId !== "layout-profile") throw new Error("Unexpected layout Profile")
        if (provider === "openai") return openAiChoices(profileId, refreshed)
        return AvailableModelsResponse.create({
            status: { profileId },
            providers: [{ provider, models: [{ id: modelId }, { id: "gpt-6.2-sol" }] }],
        })
    })
    const refresh = spyOn(ModelsServiceClient, "refreshProviderModels").mockImplementation(async (request) => {
        if (!request.forceRefresh || request.profileId !== "layout-profile") throw new Error("Unexpected model discovery")
        await new Promise((resolve) => setTimeout(resolve, 1500))
        refreshed = true
        return { values: [] }
    })
    return () => {
        profiles.mockRestore()
        refresh.mockRestore()
        read.mockRestore()
    }
}

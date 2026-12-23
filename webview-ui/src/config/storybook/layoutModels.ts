import { ApiProfilesResponse } from "@shared/proto/dline/profile"
import { spyOn } from "storybook/test"
import { FileServiceClient, ModelsServiceClient } from "@/services/grpc-client"

/** Only the existing Task Layout preview owns these local model responses. */
export function mockLayoutModels() {
    const modelId = "gpt-6.3-astra"
    const profiles = spyOn(FileServiceClient, "getApiProfiles").mockResolvedValue(
        ApiProfilesResponse.create({
            profiles: [
                {
                    id: "layout-profile",
                    name: "Codex",
                    provider: "openai-codex",
                    modelId,
                    openaiCodex: { serviceTier: "auto", serviceTierEnabled: true, reasoning: { effort: "high" } },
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
    const refresh = spyOn(ModelsServiceClient, "refreshProviderModels").mockResolvedValue({ values: [modelId, "gpt-6.2-sol"] })
    return () => {
        profiles.mockRestore()
        refresh.mockRestore()
    }
}

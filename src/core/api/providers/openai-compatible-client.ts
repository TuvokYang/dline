import type { ApiProfile } from "@shared/proto/dline/profile"
import type OpenAI from "openai"
import { createAzureOpenAiClient } from "./azure-openai-client"
import { createOpenAIClientForProfile } from "./openai-client-factory"

/** Select the data plane for shared OpenAI-format operations such as image generation. */
export function createOpenAiCompatibleClient(profile: ApiProfile): OpenAI {
    return profile.provider === "azure-openai" ? createAzureOpenAiClient(profile) : createOpenAIClientForProfile(profile)
}

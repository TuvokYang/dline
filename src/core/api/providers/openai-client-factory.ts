import type { ApiProfile } from "@shared/proto/dline/profile"
import type OpenAI from "openai"
import { createOpenAIClient } from "@/shared/net"

export function createOpenAIClientForProfile(profile: ApiProfile): OpenAI {
    if (!profile.apiKey) throw new Error("OpenAI API key is required")
    return createOpenAIClient({
        baseURL: profile.baseUrl,
        apiKey: profile.apiKey,
        defaultHeaders: profile.openai?.openAiHeaders,
    })
}

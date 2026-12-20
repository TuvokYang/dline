import { DefaultAzureCredential, getBearerTokenProvider } from "@azure/identity"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { parseAzureOpenAiEndpoint } from "@shared/providers/azure-openai-endpoint"
import { AzureOpenAI, type OpenAI } from "openai"
import { buildExternalBasicHeaders } from "@/services/EnvUtils"
import { createOpenAIClient, providerFetch } from "@/shared/net"

function azureToken(endpoint: URL, legacy: boolean): () => Promise<string> {
    const scope = endpoint.hostname.endsWith(".azure.us")
        ? "https://cognitiveservices.azure.us/.default"
        : legacy
          ? "https://cognitiveservices.azure.com/.default"
          : "https://ai.azure.com/.default"
    return getBearerTokenProvider(new DefaultAzureCredential(), scope)
}

export function resolveAzureOpenAiEndpoint(profile: ApiProfile): URL | undefined {
    const savedEndpoint = profile.baseUrl?.trim()
    const endpoint = savedEndpoint || (profile.azureOpenai?.legacyApiVersion ? process.env.AZURE_OPENAI_ENDPOINT : undefined)
    return parseAzureOpenAiEndpoint(endpoint)
}

/** The Azure data plane owns endpoint normalization, authentication and API version selection. */
export function createAzureOpenAiClient(profile: ApiProfile, tokenProvider?: () => Promise<string>): OpenAI {
    const endpoint = resolveAzureOpenAiEndpoint(profile)
    if (!endpoint) throw new Error("An Azure OpenAI resource endpoint is required")

    const config = profile.azureOpenai
    const legacyVersion = config?.legacyApiVersion?.trim()
    const token = config?.useEntraId ? (tokenProvider ?? azureToken(endpoint, Boolean(legacyVersion))) : undefined
    const apiKey = profile.apiKey
    if (!token && !apiKey) throw new Error("An Azure resource API key or Microsoft Entra ID is required")

    if (!legacyVersion) {
        return createOpenAIClient({
            baseURL: new URL("/openai/v1/", endpoint).href,
            apiKey: token ?? apiKey,
            defaultHeaders: config?.openAiHeaders,
        })
    }

    if (endpoint.pathname === "/") endpoint.pathname = "/openai"
    const options = {
        baseURL: endpoint.href,
        apiVersion: legacyVersion,
        maxRetries: 0,
        defaultHeaders: { ...buildExternalBasicHeaders(), ...config?.openAiHeaders },
        fetch: providerFetch,
    }
    return token ? new AzureOpenAI({ ...options, azureADTokenProvider: token }) : new AzureOpenAI({ ...options, apiKey })
}

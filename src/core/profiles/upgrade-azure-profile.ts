import { openAiModels } from "@core/api/providers/models/openai"
import { azureOpenAiDefaultApiVersion, openAiModelInfoSaneDefaults } from "@core/api/providers/models/openai-compatible"
import { ApiFormat } from "@shared/proto/dline/models/metadata"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { AzureOpenAiProviderConfig } from "@shared/proto/dline/provider/azure_openai"
import { OpenAiProviderConfig } from "@shared/proto/dline/provider/openai"
import { openAiEndpointToApiFormat, resolveApiFormat } from "@shared/providers/api-format"
import { parseAzureOpenAiEndpoint } from "@shared/providers/azure-openai-endpoint"
import { resolveOpenAIProviderModel } from "@shared/providers/openai-model-info"

function legacyApiFormat(profile: ApiProfile): ApiFormat {
    const id = profile.modelId || profile.modelInfo?.id || ""
    const model = profile.modelInfo?.id === id ? profile.modelInfo : openAiModels[id]
    const info = resolveOpenAIProviderModel(id, model ?? openAiModelInfoSaneDefaults, openAiModels)
    return resolveApiFormat(
        profile.openai?.apiFormat ?? openAiEndpointToApiFormat(profile.openai?.apiEndpoint),
        info,
        ApiFormat.OPENAI_CHAT,
    )
}

/** Move only Azure resource profiles. OpenAI-compatible gateways keep their original connection. */
export function upgradeAzureProfile(profile: ApiProfile): boolean {
    if (profile.provider !== "openai") return false
    const {
        azureApiVersion,
        azureIdentity,
        customModelEnabled: _customModelEnabled,
        apiEndpoint,
        ...settings
    } = profile.openai ?? OpenAiProviderConfig.create()
    const explicitAzure = Boolean(azureApiVersion || azureIdentity)
    const baseUrl = profile.baseUrl?.trim()
    const endpoint = parseAzureOpenAiEndpoint(baseUrl)
    const oldAzureRoute = Boolean(endpoint && !profile.modelId.toLowerCase().includes("deepseek"))

    // A missing URL can come from the legacy SDK environment, not a custom gateway.
    if (oldAzureRoute || (explicitAzure && (endpoint || !baseUrl))) {
        profile.azureOpenai = AzureOpenAiProviderConfig.create({
            ...settings,
            apiFormat: legacyApiFormat(profile),
            useEntraId: azureIdentity,
            legacyApiVersion: azureApiVersion || azureOpenAiDefaultApiVersion,
        })
        profile.provider = "azure-openai"
        profile.openai = undefined
        return true
    }

    if (explicitAzure || azureApiVersion !== undefined) {
        profile.openai = OpenAiProviderConfig.create({ ...settings, apiEndpoint, customModelEnabled: _customModelEnabled })
        return true
    }
    return false
}

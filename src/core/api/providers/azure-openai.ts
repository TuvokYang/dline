import { openAiModelInfoSaneDefaults } from "@shared/api"
import { ApiFormat } from "@shared/proto/dline/models/metadata"
import { parseAzureOpenAiEndpoint } from "@shared/providers/azure-openai-endpoint"
import type { ApiHandlerContext } from "../ApiHandler"
import { createAzureOpenAiClient } from "./azure-openai-client"
import { OpenAiProtocolHandler } from "./openai"

export class AzureOpenAiHandler extends OpenAiProtocolHandler {
    constructor(ctx: ApiHandlerContext) {
        const { apiKey, azureOpenai, baseUrl } = ctx.profile
        super(ctx, {
            label: "Azure OpenAI",
            config: azureOpenai,
            selectedFormat: azureOpenai?.apiFormat,
            defaultFormat: azureOpenai?.legacyApiVersion ? ApiFormat.OPENAI_CHAT : ApiFormat.OPENAI_RESPONSES,
            createClient: () => createAzureOpenAiClient(ctx.profile),
            // Azure deployment names do not identify a model in the public OpenAI catalog.
            modelInfo: (_id, override) => override ?? openAiModelInfoSaneDefaults,
            websocketAuth:
                azureOpenai?.legacyApiVersion && !azureOpenai.useEntraId && apiKey && parseAzureOpenAiEndpoint(baseUrl)
                    ? { "api-key": apiKey }
                    : undefined,
        })
    }
}

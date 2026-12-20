import { discoverCodexModels } from "@core/model-registry/remote/codex-models"
import { ModelInfo, type OpenAiCodexModelsRequest, ProviderModelGroup } from "@shared/proto/dline/models"
import { openAiCodexOAuthManager } from "@/integrations/openai-codex/oauth"
import type { Controller } from ".."
import { requireOpenAiCodexProfile } from "../account/openAiCodexProfileTarget"

/** Publish only the presets visible to the requested Profile's Codex account. */
export async function refreshOpenAiCodexModels(
    _controller: Controller,
    request: OpenAiCodexModelsRequest,
): Promise<ProviderModelGroup> {
    const profile = await requireOpenAiCodexProfile(request.profileId)
    const credential = await openAiCodexOAuthManager.getCredentialContext(profile.id)
    const models = credential ? await discoverCodexModels(profile.id, credential, { forceRefresh: request.forceRefresh }) : {}
    return ProviderModelGroup.create({
        provider: "openai-codex",
        providerName: "ChatGPT Subscription",
        models: Object.values(models).map((model) => ModelInfo.create(model)),
    })
}

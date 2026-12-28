import { useProviderModels } from "@components/settings/providers/useProviderModels"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import { withTaskModel } from "@shared/providers/task-model"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { type ModelProfileFacts, resolveModelProfileFacts } from "./ModelProfileTooltip"

/**
 * Resolve the facts one Profile tooltip may report from authoritative metadata.
 *
 * A Profile is not the only place its own limits live. A provider-owned
 * configuration (for example `openai.capabilities` for an OpenAI-compatible
 * endpoint) declares capabilities and prices, and the provider's catalog
 * declares them for a listed model. `resolveProfileModelInfo` is the one shared
 * resolver that combines them, and the request handler and the settings card
 * read it too, so a tooltip built here cannot drift from what the model will
 * actually be asked to do.
 *
 * Nothing is defaulted here. A fact neither source declares stays absent, and
 * the surface reports an explicit unknown instead of a fabricated value.
 */
export function useModelProfileFacts(profile: ApiProfile | undefined, title: string, modelId?: string): ModelProfileFacts {
    const { t } = useUiTranslation()
    // Rows already carry the selected declaration. Only a temporary override needs the active catalog.
    const catalog = useProviderModels(modelId && modelId !== profile?.modelId ? profile : undefined)
    const providerModels = { models: catalog.models, defaultModelId: catalog.defaultModelId }
    const selectedProfile = profile ? withTaskModel(profile, modelId, providerModels) : undefined
    const modelInfo = selectedProfile ? resolveProfileModelInfo(selectedProfile, providerModels) : undefined
    return resolveModelProfileFacts(selectedProfile, modelInfo, title, t)
}

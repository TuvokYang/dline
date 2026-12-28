import type { ModelCapabilities } from "@shared/proto/dline/models/metadata"
import type { ImageGenerationProfile } from "@shared/proto/dline/profile"
import { editCapabilities } from "@shared/providers/effective-model-info"
import {
    canStoreRegistryModelInfoOverrides,
    getModelInfoOverrideFields,
    mergeModelInfo,
    pickModelInfoOverride,
} from "@shared/providers/model-info-overrides"
import { pickSearchOverride, supportsSearchOverride } from "@shared/providers/model-web-search"
import { PROFILE_PROVIDER_KEYS, resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import type { ReactNode } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ModelConfiguration } from "../common/ModelConfiguration"
import { AIhubmixProvider } from "./AihubmixProvider"
import { AnthropicProvider } from "./AnthropicProvider"
import { AntigravityProvider } from "./AntigravityProvider"
import { AskSageProvider } from "./AskSageProvider"
import { AzureOpenAIProvider } from "./AzureOpenAIProvider"
import { BasetenProvider } from "./BasetenProvider"
import { BedrockProvider } from "./BedrockProvider"
import { CerebrasProvider } from "./CerebrasProvider"
import { ClaudeCodeProvider } from "./ClaudeCodeProvider"
import { ClineProvider } from "./ClineProvider"
import { DeepSeekProvider } from "./DeepSeekProvider"
import { DifyProvider } from "./DifyProvider"
import { DoubaoProvider } from "./DoubaoProvider"
import { FireworksProvider } from "./FireworksProvider"
import { GeminiProvider } from "./GeminiProvider"
import { GroqProvider } from "./GroqProvider"
import { HicapProvider } from "./HicapProvider"
import { HuaweiCloudMaasProvider } from "./HuaweiCloudMaasProvider"
import { HuggingFaceProvider } from "./HuggingFaceProvider"
import { ImageSourceSettings } from "./ImageSourceSettings"
import { LiteLlmProvider } from "./LiteLlmProvider"
import { LMStudioProvider } from "./LMStudioProvider"
import { MinimaxProvider } from "./MiniMaxProvider"
import { MistralProvider } from "./MistralProvider"
import { MoonshotProvider } from "./MoonshotProvider"
import { NebiusProvider } from "./NebiusProvider"
import { NousResearchProvider } from "./NousresearchProvider"
import { OcaProvider } from "./OcaProvider"
import { OllamaProvider } from "./OllamaProvider"
import { OpenAIProvider } from "./OpenAIProvider"
import { OpenAiCodexProvider } from "./OpenAiCodexProvider"
import { OpenCodeProvider } from "./OpenCodeProvider"
import { OpenRouterProvider } from "./OpenRouterProvider"
import type { ApiProfile } from "./ProviderProfile"
import { QwenCodeProvider } from "./QwenCodeProvider"
import { QwenProvider } from "./QwenProvider"
import { RequestyProvider } from "./RequestyProvider"
import { SambanovaProvider } from "./SambanovaProvider"
import { SapAiCoreProvider } from "./SapAiCoreProvider"
import { TogetherProvider } from "./TogetherProvider"
import { usePendingProviderConfig } from "./usePendingProviderConfig"
import { useProviderModels } from "./useProviderModels"
import { VercelAIGatewayProvider } from "./VercelAIGatewayProvider"
import { VertexProvider } from "./VertexProvider"
import { VSCodeLmProvider } from "./VSCodeLmProvider"
import { WandbProvider } from "./WandbProvider"
import { WebToolsModeControl } from "./WebToolsModeControl"
import { XaiGrokProvider } from "./XaiGrokProvider"
import { XaiProvider } from "./XaiProvider"
import { ZAiProvider } from "./ZAiProvider"

interface ApiProfileEditorProps {
    profile: ApiProfile
    isPopup?: boolean
    imageProfiles?: readonly ImageGenerationProfile[]
    onUpdateProfile: (updates: Partial<ApiProfile>) => void
}

interface SharedCapabilitiesProps {
    profile: ApiProfile
    catalog: ReturnType<typeof useProviderModels>
    onUpdate: (updates: Partial<ApiProfile>) => void
    children: ReactNode
}

/** Providers without a dedicated capability editor share the same two Profile overrides. */
function SharedCapabilities({ profile, catalog, onUpdate, children }: SharedCapabilitiesProps) {
    const key = PROFILE_PROVIDER_KEYS[profile.provider]
    const config = key ? profile[key] : undefined
    const { latest, publish } = usePendingProviderConfig<{ capabilities?: ModelCapabilities }>(profile.id, config ?? {})
    const local = profile.provider === "lmstudio" || profile.provider === "ollama" || profile.provider === "litellm"
    const model = resolveProfileModelInfo(profile, {
        models: catalog.models,
        defaultModelId: local ? undefined : catalog.defaultModelId,
    })
    const update = (edits: Partial<ModelCapabilities>) => {
        if (!key) return
        const base = latest()
        const next = {
            ...base,
            capabilities: editCapabilities(base.capabilities, edits),
            // Retire the old string only when the user replaces or clears the window itself.
            ...(edits.contextWindow !== undefined && key === "ollama" && { ollamaApiOptionsCtxNum: "" }),
            ...(edits.contextWindow !== undefined && key === "lmstudio" && { lmStudioNumCtx: "" }),
        }
        publish(next)
        onUpdate({ [key]: next })
    }
    return (
        <ModelConfiguration
            capabilityControls={children}
            fields={{ capabilities: ["contextWindow", "maxTokens"] }}
            key={model.id}
            limits={model.capabilities}
            onCapabilitiesUpdate={update}
        />
    )
}

/**
 * Glue component that renders the appropriate existing Provider component
 * based on profile.provider, passing profile + onUpdate for profile-driven API.
 * Does NOT know about profile list structure.
 */
const ApiProfileEditor: React.FC<ApiProfileEditorProps> = ({ profile, isPopup, imageProfiles, onUpdateProfile }) => {
    const { t } = useUiTranslation()
    const showModelOptions = true
    const catalog = useProviderModels(profile)
    const { models } = catalog

    const onUpdate = (updates: Partial<ApiProfile>) => {
        const normalized = { ...updates }
        if ("modelInfo" in normalized && normalized.modelInfo) {
            const modelId = normalized.modelId ?? profile.modelId
            const baseModelInfo = modelId ? models[modelId] : undefined
            if (baseModelInfo) {
                const overrides = canStoreRegistryModelInfoOverrides(profile.provider)
                    ? pickModelInfoOverride(normalized.modelInfo, baseModelInfo, getModelInfoOverrideFields(profile.provider))
                    : undefined
                const search = supportsSearchOverride(profile.provider)
                    ? pickSearchOverride(baseModelInfo, normalized.modelInfo)
                    : undefined
                normalized.modelInfo = mergeModelInfo(search, overrides)
            }
        }
        onUpdateProfile(normalized)
    }

    const common = { isPopup, onUpdate, profile, showModelOptions }
    const webTools = <WebToolsModeControl onChange={(webToolsMode) => onUpdate({ webToolsMode })} value={profile.webToolsMode} />
    // The global feature switch owns whether image generation is available at all.
    const images =
        imageProfiles === undefined ? undefined : (
            <ImageSourceSettings imageProfiles={imageProfiles} onUpdate={onUpdate} profile={profile} />
        )
    const sharedControls = (
        <>
            {webTools}
            {images}
        </>
    )
    const sharedSection = (
        <SharedCapabilities catalog={catalog} key={`${profile.id}:${profile.provider}`} onUpdate={onUpdate} profile={profile}>
            {sharedControls}
        </SharedCapabilities>
    )

    // Every provider the app can select is listed explicitly. A new provider
    // must add its editor here instead of inheriting a catch-all layout.
    switch (profile.provider) {
        case "openai-codex":
            return <OpenAiCodexProvider {...common} imageProfiles={imageProfiles} webTools={webTools} />
        case "openai":
            return <OpenAIProvider {...common} imageProfiles={imageProfiles} />
        case "azure-openai":
            return <AzureOpenAIProvider onUpdate={onUpdate} profile={profile} webTools={sharedControls} />
        case "anthropic":
            return <AnthropicProvider {...common} webTools={sharedControls} />
        case "deepseek":
            return <DeepSeekProvider {...common} imageControls={images} />
        case "opencode":
            return <OpenCodeProvider {...common} webTools={sharedControls} />
        case "antigravity":
            return <AntigravityProvider {...common} webTools={sharedControls} />
        case "moonshot":
            return <MoonshotProvider {...common} imageControls={images} />
        case "cline":
            return <ClineProvider {...common} capabilitySection={sharedSection} />
        case "gemini":
            return <GeminiProvider {...common} capabilitySection={sharedSection} />
        case "bedrock":
            return <BedrockProvider {...common} capabilitySection={sharedSection} />
        case "vscode-lm":
            return <VSCodeLmProvider capabilitySection={sharedSection} onUpdate={onUpdate} profile={profile} />
        case "openrouter":
            return <OpenRouterProvider {...common} capabilitySection={sharedSection} />
        case "ollama":
            return <OllamaProvider {...common} capabilitySection={sharedSection} />
        case "vertex":
            return <VertexProvider {...common} capabilitySection={sharedSection} />
        case "litellm":
            return <LiteLlmProvider {...common} capabilitySection={sharedSection} />
        case "claude-code":
            return <ClaudeCodeProvider {...common} capabilitySection={sharedSection} />
        case "sapaicore":
            return <SapAiCoreProvider {...common} capabilitySection={sharedSection} />
        case "mistral":
            return <MistralProvider {...common} capabilitySection={sharedSection} />
        case "zai":
            return <ZAiProvider {...common} capabilitySection={sharedSection} />
        case "groq":
            return <GroqProvider {...common} capabilitySection={sharedSection} />
        case "cerebras":
            return <CerebrasProvider {...common} capabilitySection={sharedSection} />
        case "vercel-ai-gateway":
            return <VercelAIGatewayProvider {...common} capabilitySection={sharedSection} />
        case "baseten":
            return <BasetenProvider {...common} capabilitySection={sharedSection} />
        case "requesty":
            return <RequestyProvider {...common} capabilitySection={sharedSection} />
        case "fireworks":
            return <FireworksProvider {...common} capabilitySection={sharedSection} />
        case "together":
            return <TogetherProvider {...common} capabilitySection={sharedSection} />
        case "qwen":
            return <QwenProvider {...common} capabilitySection={sharedSection} />
        case "qwen-code":
            return <QwenCodeProvider {...common} capabilitySection={sharedSection} />
        case "doubao":
            return <DoubaoProvider {...common} capabilitySection={sharedSection} />
        case "lmstudio":
            return <LMStudioProvider {...common} capabilitySection={sharedSection} />
        case "huggingface":
            return <HuggingFaceProvider {...common} capabilitySection={sharedSection} />
        case "nebius":
            return <NebiusProvider {...common} capabilitySection={sharedSection} />
        case "asksage":
            return <AskSageProvider {...common} capabilitySection={sharedSection} />
        case "xai":
            return <XaiProvider {...common} imageControls={images} />
        case "xai-grok":
            return <XaiGrokProvider {...common} imageControls={images} />
        case "sambanova":
            return <SambanovaProvider {...common} capabilitySection={sharedSection} />
        case "huawei-cloud-maas":
            return <HuaweiCloudMaasProvider {...common} capabilitySection={sharedSection} />
        case "dify":
            return <DifyProvider {...common} capabilitySection={sharedSection} />
        case "oca":
            return <OcaProvider {...common} capabilitySection={sharedSection} />
        case "minimax":
            return <MinimaxProvider {...common} capabilitySection={sharedSection} />
        case "hicap":
            return <HicapProvider {...common} capabilitySection={sharedSection} />
        case "aihubmix":
            return <AIhubmixProvider {...common} capabilitySection={sharedSection} />
        case "nousResearch":
            return <NousResearchProvider {...common} capabilitySection={sharedSection} />
        case "wandb":
            return <WandbProvider {...common} capabilitySection={sharedSection} />
    }
    return <div className="text-xs text-description">{t("settings.ui.configureProvider")}</div>
}

export default ApiProfileEditor

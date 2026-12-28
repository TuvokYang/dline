/**
 * Grok Subscription (`xai-grok`) remote model listing via `cli-chat-proxy.grok.com/v1/models`.
 *
 * Extends {@link XaiModelSource} so chat filtering, family capability fallback,
 * context windows, reasoning efforts and API format declarations remain in one
 * place while overriding authentication (profile-scoped OAuth Bearer + 401
 * single-retry refresh), cli-chat-proxy identity headers and pricing omission
 * (subscription billing never publishes per-token USD rates).
 */
import { xaiGrokDefaultModelId } from "@core/api/providers/models/xai"
import { type XaiGrokCredentialContext, xaiGrokOAuthManager } from "@integrations/xai-grok/oauth"
import {
    buildXaiGrokProxyHeaders,
    resolveXaiGrokRuntimeConfig,
    XAI_GROK_PRODUCTION_RUNTIME_CONFIG,
    type XaiGrokRuntimeConfig,
} from "@integrations/xai-grok/runtime-config"
import type { ModelPricing } from "@shared/proto/dline/models/metadata"
import type { ModelInfo } from "@shared/providers/types"
import { Logger } from "@shared/services/Logger"
import { isRecord } from "../model-listing-source"
import type { ProviderRemoteContext } from "../model-source"
import { XaiModelSource } from "./xai"

interface XaiGrokListingCredentialProvider {
    getCredentialContext(profileId: string): Promise<XaiGrokCredentialContext | null>
    forceRefreshCredentialContext(profileId: string): Promise<XaiGrokCredentialContext | null>
}

export interface XaiGrokModelSourceOptions {
    readonly credentialProvider?: XaiGrokListingCredentialProvider
    readonly runtimeConfig?: XaiGrokRuntimeConfig
}

export class XaiGrokModelSource extends XaiModelSource {
    override readonly providerId = "xai-grok"
    override readonly providerName = "Grok Subscription"
    override readonly billingMode = "subscription"
    override readonly requiresApiKey = false
    override readonly preferredDefaultModelId = xaiGrokDefaultModelId
    protected override readonly defaultBaseUrl = XAI_GROK_PRODUCTION_RUNTIME_CONFIG.apiBaseUrl

    private readonly credentialProvider: XaiGrokListingCredentialProvider
    private readonly fixedRuntimeConfig?: XaiGrokRuntimeConfig

    constructor(options: XaiGrokModelSourceOptions = {}) {
        super()
        this.credentialProvider = options.credentialProvider ?? xaiGrokOAuthManager
        this.fixedRuntimeConfig = options.runtimeConfig
    }

    override async fetchModels(context: ProviderRemoteContext): Promise<Record<string, ModelInfo>> {
        const profileId = context.profileId?.trim()
        if (!profileId) {
            Logger.debug("[XaiGrokModelSource] Listing skipped: Profile identity is missing")
            return {}
        }

        let credential = await this.credentialProvider.getCredentialContext(profileId)
        if (!credential) {
            Logger.warn("[XaiGrokModelSource] Listing skipped: Profile OAuth credential is unavailable")
            return {}
        }

        const runtimeConfig = this.fixedRuntimeConfig ?? resolveXaiGrokRuntimeConfig()
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const requestContext: ProviderRemoteContext = {
                    ...context,
                    profileId,
                    // Never send OAuth Bearer tokens to an arbitrary custom baseUrl.
                    baseUrl: runtimeConfig.apiBaseUrl,
                    apiKey: credential.accessToken,
                    vendorCredentials: {
                        ...(credential.accountId ? { accountId: credential.accountId } : {}),
                        cliVersion: runtimeConfig.cliVersion,
                        userAgent: runtimeConfig.userAgent,
                    },
                }
                return await super.fetchModels(requestContext)
            } catch (error) {
                const unauthorized = error instanceof Error && /status 401\b/.test(error.message)
                if (!unauthorized || attempt > 0) {
                    throw error
                }
                Logger.debug("[XaiGrokModelSource] Listing received 401; refreshing the Profile OAuth credential")
                const refreshed = await this.credentialProvider.forceRefreshCredentialContext(profileId)
                if (!refreshed) throw error
                credential = refreshed
            }
        }
        return {}
    }

    protected override buildHeaders(context: ProviderRemoteContext): Record<string, string> {
        return {
            Accept: "application/json",
            ...buildXaiGrokProxyHeaders({
                accessToken: context.apiKey,
                userId: context.vendorCredentials?.accountId,
                cliVersion: context.vendorCredentials?.cliVersion,
                userAgent: context.vendorCredentials?.userAgent,
            }),
        }
    }

    protected override readPageEntries(payload: unknown): unknown[] {
        if (!isRecord(payload)) return []
        if (Array.isArray(payload.data)) return payload.data
        return Array.isArray(payload.models) ? payload.models : []
    }

    /** Subscription billing does not publish per-token USD rates. */
    protected override readPricing(_raw: unknown): ModelPricing | undefined {
        return undefined
    }
}

export const xAiGrokModelSource = new XaiGrokModelSource()

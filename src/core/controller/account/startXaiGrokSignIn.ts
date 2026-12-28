import { XaiGrokAuthFlow, type XaiGrokProfileRequest } from "@shared/proto/dline/account"
import { ShowMessageType } from "@shared/proto/dline/host/window"
import { HostProvider } from "@/hosts/host-provider"
import { xaiGrokOAuthManager } from "@/integrations/xai-grok/oauth"
import { OAuthFlowError } from "@/services/oauth"
import type { Controller } from ".."
import { logXaiGrokOAuthFailure, requireXaiGrokProfile, toXaiGrokAuthFlow } from "./xaiGrokProfileTarget"

/** Starts a browser OAuth flow owned by one explicit Grok Subscription Profile. */
export async function startXaiGrokSignIn(controller: Controller, request: XaiGrokProfileRequest): Promise<XaiGrokAuthFlow> {
    const profile = await requireXaiGrokProfile(request.profileId)
    try {
        const started = await xaiGrokOAuthManager.startAuthorizationFlow(profile.id)
        void started.result
            .then(async () => {
                HostProvider.window.showMessage({
                    type: ShowMessageType.INFORMATION,
                    message: "Successfully signed in to Grok Subscription",
                })
                await controller.postStateToWebview()
            })
            .catch((error: unknown) => {
                const code = error instanceof OAuthFlowError ? error.code : "UNKNOWN"
                logXaiGrokOAuthFailure("browser flow", error)
                if (code !== "FLOW_TIMED_OUT" && code !== "FLOW_CANCELLED") {
                    HostProvider.window.showMessage({
                        type: ShowMessageType.ERROR,
                        message: "Grok Subscription sign-in failed. Please try again.",
                    })
                }
            })
        return toXaiGrokAuthFlow(started)
    } catch (error) {
        logXaiGrokOAuthFailure("start flow", error)
        throw new Error("Grok Subscription sign-in could not be started.")
    }
}

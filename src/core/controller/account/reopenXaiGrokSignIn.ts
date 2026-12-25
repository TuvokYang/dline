import type { XaiGrokAuthFlow, XaiGrokAuthFlowRequest } from "@shared/proto/dline/account"
import { xaiGrokOAuthManager } from "@/integrations/xai-grok/oauth"
import { OAuthFlowError } from "@/services/oauth"
import type { Controller } from ".."
import { logXaiGrokOAuthFailure, requireXaiGrokFlowId, requireXaiGrokProfile, toXaiGrokAuthFlow } from "./xaiGrokProfileTarget"

/** Reopens the browser for an active Grok Subscription OAuth flow and refreshes its timeout. */
export async function reopenXaiGrokSignIn(_controller: Controller, request: XaiGrokAuthFlowRequest): Promise<XaiGrokAuthFlow> {
    const profile = await requireXaiGrokProfile(request.profileId)
    const flowId = requireXaiGrokFlowId(request.flowId)
    try {
        const flow = await xaiGrokOAuthManager.reopenAuthorizationFlow(profile.id, flowId)
        return toXaiGrokAuthFlow(flow)
    } catch (error) {
        logXaiGrokOAuthFailure("reopen flow", error)
        if (error instanceof OAuthFlowError && error.code === "FLOW_TIMED_OUT") {
            throw new Error("This sign-in timed out. Start a new sign-in.")
        }
        throw new Error("Grok Subscription sign-in could not be reopened.")
    }
}

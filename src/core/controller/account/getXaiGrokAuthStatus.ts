import { XaiGrokAuthStatusResponse, type XaiGrokProfileRequest } from "@shared/proto/dline/account"
import { xaiGrokOAuthManager } from "@/integrations/xai-grok/oauth"
import type { Controller } from ".."
import {
    logXaiGrokOAuthFailure,
    requireXaiGrokProfile,
    toXaiGrokAccount,
    toXaiGrokAuthFlow,
    toXaiGrokAuthStatus,
    toXaiGrokFlowOutcome,
} from "./xaiGrokProfileTarget"

export async function getXaiGrokAuthStatus(
    _controller: Controller,
    request: XaiGrokProfileRequest,
): Promise<XaiGrokAuthStatusResponse> {
    const profile = await requireXaiGrokProfile(request.profileId)
    try {
        const [context, status] = await Promise.all([
            xaiGrokOAuthManager.getAccountIdentity(profile.id),
            xaiGrokOAuthManager.getAuthStatus(profile.id),
        ])
        const flow = xaiGrokOAuthManager.getActiveAuthorizationFlow(profile.id)
        const outcome = xaiGrokOAuthManager.getLastAuthorizationFlowOutcome(profile.id)
        return XaiGrokAuthStatusResponse.create({
            profileId: profile.id,
            status: toXaiGrokAuthStatus(status),
            flowId: flow?.flowId ?? "",
            activeFlow: flow ? toXaiGrokAuthFlow(flow) : undefined,
            lastFlowOutcome: outcome ? toXaiGrokFlowOutcome(outcome) : undefined,
            account: toXaiGrokAccount(context),
        })
    } catch (error) {
        logXaiGrokOAuthFailure("read status", error)
        throw new Error("Grok Subscription sign-in status could not be read.")
    }
}

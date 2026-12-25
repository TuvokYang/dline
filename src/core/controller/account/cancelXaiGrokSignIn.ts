import type { XaiGrokAuthFlowRequest } from "@shared/proto/dline/account"
import { Empty } from "@shared/proto/dline/common"
import { xaiGrokOAuthManager } from "@/integrations/xai-grok/oauth"
import type { Controller } from ".."
import { logXaiGrokOAuthFailure, requireXaiGrokFlowId, requireXaiGrokProfile } from "./xaiGrokProfileTarget"

export async function cancelXaiGrokSignIn(_controller: Controller, request: XaiGrokAuthFlowRequest): Promise<Empty> {
    const profile = await requireXaiGrokProfile(request.profileId)
    const flowId = requireXaiGrokFlowId(request.flowId)
    try {
        await xaiGrokOAuthManager.cancelAuthorizationFlow(profile.id, flowId)
        return Empty.create({})
    } catch (error) {
        logXaiGrokOAuthFailure("cancel flow", error)
        throw new Error("Grok Subscription sign-in could not be cancelled.")
    }
}

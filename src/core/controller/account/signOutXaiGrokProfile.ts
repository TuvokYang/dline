import type { XaiGrokProfileRequest } from "@shared/proto/dline/account"
import { Empty } from "@shared/proto/dline/common"
import { xaiGrokOAuthManager } from "@/integrations/xai-grok/oauth"
import type { Controller } from ".."
import { logXaiGrokOAuthFailure, requireXaiGrokProfile } from "./xaiGrokProfileTarget"

/** Signs out one explicit Grok Subscription Profile and clears only its credential. */
export async function signOutXaiGrokProfile(controller: Controller, request: XaiGrokProfileRequest): Promise<Empty> {
    const profile = await requireXaiGrokProfile(request.profileId)
    try {
        await xaiGrokOAuthManager.clearCredentials(profile.id)
        await controller.postStateToWebview()
        return Empty.create({})
    } catch (error) {
        logXaiGrokOAuthFailure("sign out", error)
        throw new Error("Grok Subscription sign-out could not be completed.")
    }
}

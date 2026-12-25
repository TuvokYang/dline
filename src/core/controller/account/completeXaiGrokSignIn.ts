import { workspaceAccountUsageService } from "@core/account-usage/WorkspaceAccountUsageService"
import { XaiGrokAuthStatusResponse, type XaiGrokPastedValueRequest } from "@shared/proto/dline/account"
import { xaiGrokOAuthManager } from "@/integrations/xai-grok/oauth"
import { OAuthFlowError } from "@/services/oauth"
import type { Controller } from ".."
import {
    logXaiGrokOAuthFailure,
    requireXaiGrokFlowId,
    requireXaiGrokProfile,
    toXaiGrokAccount,
    toXaiGrokAuthStatus,
} from "./xaiGrokProfileTarget"

const FAILURE_MESSAGES: Partial<Record<string, string>> = {
    FLOW_TIMED_OUT: "This sign-in timed out. Start a new sign-in.",
    FLOW_NOT_FOUND: "This sign-in is no longer active. Start a new sign-in.",
    STATE_MISMATCH: "That value belongs to another sign-in attempt. Start a new sign-in.",
    MANUAL_CODE_INVALID: "Paste the full callback URL or the authorization code.",
    CALLBACK_URI_MISMATCH: "That callback URL does not match this sign-in.",
}

/** Completes an active Grok Subscription OAuth flow from a pasted callback URL or authorization code. */
export async function completeXaiGrokSignIn(
    controller: Controller,
    request: XaiGrokPastedValueRequest,
): Promise<XaiGrokAuthStatusResponse> {
    const profile = await requireXaiGrokProfile(request.profileId)
    const flowId = requireXaiGrokFlowId(request.flowId)
    try {
        await xaiGrokOAuthManager.completeFromPastedValue({
            profileId: profile.id,
            flowId,
            pastedValue: request.pastedValue,
        })
    } catch (error) {
        logXaiGrokOAuthFailure("complete sign-in", error)
        const code = error instanceof OAuthFlowError ? error.code : "UNKNOWN"
        throw new Error(FAILURE_MESSAGES[code] ?? "Grok Subscription sign-in could not be completed.")
    }

    workspaceAccountUsageService.invalidateProfile(profile.id)
    const [context, status] = await Promise.all([
        xaiGrokOAuthManager.getAccountIdentity(profile.id),
        xaiGrokOAuthManager.getAuthStatus(profile.id),
    ])
    await controller.postStateToWebview()
    return XaiGrokAuthStatusResponse.create({
        profileId: profile.id,
        status: toXaiGrokAuthStatus(status),
        flowId: "",
        account: toXaiGrokAccount(context),
    })
}

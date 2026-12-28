import type { OpenAiCodexAuthFlow, OpenAiCodexAuthFlowRequest } from "@shared/proto/dline/account"
import { openAiCodexOAuthManager } from "@/integrations/openai-codex/oauth"
import { OAuthFlowError } from "@/services/oauth"
import type { Controller } from ".."
import {
    logOpenAiCodexOAuthFailure,
    requireOpenAiCodexFlowId,
    requireOpenAiCodexProfile,
    toOpenAiCodexAuthFlow,
} from "./openAiCodexProfileTarget"

/** Reopens the browser for an active OpenAI Codex OAuth flow and refreshes its timeout. */
export async function reopenOpenAiCodexSignIn(
    _controller: Controller,
    request: OpenAiCodexAuthFlowRequest,
): Promise<OpenAiCodexAuthFlow> {
    const profile = await requireOpenAiCodexProfile(request.profileId)
    const flowId = requireOpenAiCodexFlowId(request.flowId)
    try {
        const flow = await openAiCodexOAuthManager.reopenAuthorizationFlow(profile.id, flowId)
        return toOpenAiCodexAuthFlow(flow)
    } catch (error) {
        logOpenAiCodexOAuthFailure("reopen flow", error)
        if (error instanceof OAuthFlowError && error.code === "FLOW_TIMED_OUT") {
            throw new Error("OpenAI Codex OAUTH authentication timed out. Start a new authentication flow.")
        }
        throw new Error("OpenAI Codex sign-in could not be reopened.")
    }
}

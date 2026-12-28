import type { ClaudeCodeAuthFlow, ClaudeCodeReopenSignInRequest } from "@shared/proto/dline/account"
import { claudeCodeOAuthManager } from "@/integrations/anthropic-claude-code/oauth"
import { OAuthFlowError } from "@/services/oauth"
import type { Controller } from ".."
import {
    logClaudeCodeOAuthFailure,
    requireClaudeCodeFlowId,
    requireClaudeCodeProfile,
    toClaudeCodeAuthFlow,
} from "./claudeCodeProfileTarget"

/** Reopens the browser for an active Claude Code OAuth flow and refreshes its timeout. */
export async function reopenClaudeCodeSignIn(
    _controller: Controller,
    request: ClaudeCodeReopenSignInRequest,
): Promise<ClaudeCodeAuthFlow> {
    const profile = await requireClaudeCodeProfile(request.profileId)
    const flowId = requireClaudeCodeFlowId(request.flowId)
    try {
        const flow = await claudeCodeOAuthManager.reopenAuthorizationFlow(profile.id, flowId, request.useManualUrl === true)
        return toClaudeCodeAuthFlow(flow)
    } catch (error) {
        logClaudeCodeOAuthFailure("reopen flow", error)
        if (error instanceof OAuthFlowError && error.code === "FLOW_TIMED_OUT") {
            throw new Error("This sign-in timed out. Start a new sign-in.")
        }
        throw new Error("Claude Code sign-in could not be reopened.")
    }
}

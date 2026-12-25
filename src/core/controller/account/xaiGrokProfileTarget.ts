import {
    OpenAiCodexBrowserOpenStatus,
    OpenAiCodexFlowStatus,
    XaiGrokAccount,
    XaiGrokAuthFlow,
    XaiGrokAuthStatus,
    XaiGrokFlowOutcome,
} from "@shared/proto/dline/account"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { readApiProfilesFresh } from "@/core/controller/file/getApiProfiles"
import type {
    XaiGrokAccountIdentity,
    XaiGrokAuthorizationFlow,
    XaiGrokAuthorizationFlowOutcome,
    XaiGrokProfileAuthStatus,
} from "@/integrations/xai-grok/oauth"
import { OAuthFlowError } from "@/services/oauth"
import { Logger } from "@/shared/services/Logger"

export async function requireXaiGrokProfile(profileId: string): Promise<ApiProfile> {
    if (typeof profileId !== "string" || profileId.length === 0) {
        throw new Error("A Grok Subscription Profile ID is required.")
    }
    const profile = (await readApiProfilesFresh()).find((candidate) => candidate.id === profileId)
    if (!profile || profile.provider !== "xai-grok") {
        throw new Error("The requested Grok Subscription Profile does not exist.")
    }
    return profile
}

export function requireXaiGrokFlowId(flowId: string): string {
    if (typeof flowId !== "string" || flowId.length === 0) {
        throw new Error("A Grok Subscription OAuth flow ID is required.")
    }
    return flowId
}

export function toXaiGrokAuthStatus(status: XaiGrokProfileAuthStatus): XaiGrokAuthStatus {
    switch (status) {
        case "missing":
            return XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_MISSING
        case "malformed":
            return XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_MALFORMED
        case "authenticated":
            return XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_AUTHENTICATED
        case "refreshable-expired":
            return XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_REFRESHABLE_EXPIRED
        case "reauthentication-required":
            return XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_REAUTHENTICATION_REQUIRED
    }
}

export function toXaiGrokAccount(context: XaiGrokAccountIdentity | null): XaiGrokAccount | undefined {
    if (
        !context ||
        (!context.accountId && !context.displayName && !context.email && !context.accountType && !context.expiresAtMs)
    ) {
        return undefined
    }
    return XaiGrokAccount.create({
        accountId: context.accountId ?? "",
        displayName: context.displayName,
        email: context.email,
        accountType: context.accountType,
        expiresAtMs: context.expiresAtMs,
    })
}

export function toXaiGrokAuthFlow(flow: XaiGrokAuthorizationFlow): XaiGrokAuthFlow {
    return XaiGrokAuthFlow.create({
        profileId: flow.profileId,
        flowId: flow.flowId,
        authorizationUrl: flow.authorizationUrl,
        redirectUri: flow.redirectUri,
        expiresAtMs: flow.expiresAtMs,
        browserOpenStatus:
            flow.browserOpenStatus === "opened"
                ? OpenAiCodexBrowserOpenStatus.OPEN_AI_CODEX_BROWSER_OPEN_STATUS_OPENED
                : OpenAiCodexBrowserOpenStatus.OPEN_AI_CODEX_BROWSER_OPEN_STATUS_FAILED,
    })
}

export function toXaiGrokFlowOutcome(outcome: XaiGrokAuthorizationFlowOutcome): XaiGrokFlowOutcome {
    const status = {
        completed: OpenAiCodexFlowStatus.OPEN_AI_CODEX_FLOW_STATUS_COMPLETED,
        cancelled: OpenAiCodexFlowStatus.OPEN_AI_CODEX_FLOW_STATUS_CANCELLED,
        "timed-out": OpenAiCodexFlowStatus.OPEN_AI_CODEX_FLOW_STATUS_TIMED_OUT,
        failed: OpenAiCodexFlowStatus.OPEN_AI_CODEX_FLOW_STATUS_FAILED,
    }[outcome.status]
    return XaiGrokFlowOutcome.create({
        profileId: outcome.profileId,
        flowId: outcome.flowId,
        status,
        endedAtMs: outcome.endedAtMs,
    })
}

export function logXaiGrokOAuthFailure(action: string, error: unknown): void {
    const code = error instanceof OAuthFlowError ? error.code : "UNKNOWN"
    Logger.error(`[XaiGrokOAuth] ${action} failed (${code}).`)
}

import { workspaceAccountUsageService } from "@core/account-usage/WorkspaceAccountUsageService"
import { readApiProfiles } from "@core/controller/file/getApiProfiles"
import { antigravityAcpAuthManager } from "@integrations/antigravity-acp"
import { type AntigravityAuthRequest, AntigravityAuthStatusResponse } from "@shared/proto/dline/account"
import type { Controller } from ".."

function resolveRequestedBinaryPath(request: AntigravityAuthRequest): string | undefined {
    const direct = request.binaryPath?.trim()
    if (direct) return direct
    if (!request.profileId) return undefined
    try {
        const profile = readApiProfiles().find((candidate) => candidate.id === request.profileId)
        return profile?.antigravity?.binaryPath?.trim() || undefined
    } catch {
        return undefined
    }
}

/** Signs out via Antigravity ACP logout (when supported) and invalidates cached ACP processes. */
export async function signOutAntigravity(
    controller: Controller,
    request: AntigravityAuthRequest,
): Promise<AntigravityAuthStatusResponse> {
    const snapshot = await antigravityAcpAuthManager.signOut({
        binaryPath: resolveRequestedBinaryPath(request),
    })
    workspaceAccountUsageService.invalidateProvider("antigravity")
    await controller.postStateToWebview()
    return AntigravityAuthStatusResponse.create({
        status: snapshot.status,
        cliVersion: snapshot.cliVersion,
        binaryPath: snapshot.binaryPath,
        message: snapshot.message,
        supportsAgentAuth: snapshot.supportsAgentAuth,
        supportsTerminalAuth: snapshot.supportsTerminalAuth,
    })
}

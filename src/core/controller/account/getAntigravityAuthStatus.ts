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

/** Returns the Antigravity CLI availability, version, and authentication status. */
export async function getAntigravityAuthStatus(
    _controller: Controller,
    request: AntigravityAuthRequest,
): Promise<AntigravityAuthStatusResponse> {
    const snapshot = await antigravityAcpAuthManager.getAuthStatus({
        binaryPath: resolveRequestedBinaryPath(request),
    })
    return AntigravityAuthStatusResponse.create({
        status: snapshot.status,
        cliVersion: snapshot.cliVersion,
        binaryPath: snapshot.binaryPath,
        message: snapshot.message,
        supportsAgentAuth: snapshot.supportsAgentAuth,
        supportsTerminalAuth: snapshot.supportsTerminalAuth,
    })
}

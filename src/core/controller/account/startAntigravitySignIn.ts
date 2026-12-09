import { workspaceAccountUsageService } from "@core/account-usage/WorkspaceAccountUsageService"
import { readApiProfiles } from "@core/controller/file/getApiProfiles"
import { discoverProviderModels } from "@core/model-registry/remote/model-refresh"
import { antigravityAcpAuthManager } from "@integrations/antigravity-acp"
import { type AntigravityAuthRequest, AntigravitySignInResponse } from "@shared/proto/dline/account"
import { Logger } from "@shared/services/Logger"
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

/** Starts Antigravity ACP sign-in (agent auth on desktop or integrated terminal `--login`). */
export async function startAntigravitySignIn(
    controller: Controller,
    request: AntigravityAuthRequest,
): Promise<AntigravitySignInResponse> {
    const binaryPath = resolveRequestedBinaryPath(request)
    const result = await antigravityAcpAuthManager.startSignIn({
        binaryPath,
        onAuthChanged: async () => {
            await discoverProviderModels(
                "antigravity",
                {
                    profileId: request.profileId || undefined,
                    ...(binaryPath ? { vendorCredentials: { binaryPath } } : {}),
                },
                { persist: true },
            ).catch((error) => {
                Logger.debug("[startAntigravitySignIn] Model refresh after auth change failed:", error)
            })
            workspaceAccountUsageService.invalidateProvider("antigravity")
            await controller.postStateToWebview()
        },
    })

    return AntigravitySignInResponse.create({
        status: result.status,
        openedTerminal: result.openedTerminal,
        message: result.message,
    })
}

import type { ShellEnvironmentProfile, UpdateShellEnvironmentProfileRequest } from "@/shared/proto/dline/file"
import type { Controller } from ".."
import { updateShellEnvironmentProfile as writeProfile } from "./shellEnvironmentConfig"

export async function updateShellEnvironmentProfile(
    controller: Controller,
    request: UpdateShellEnvironmentProfileRequest,
): Promise<ShellEnvironmentProfile> {
    const result = await writeProfile(request)
    controller.capabilityPanel?.shell.invalidate(result.workspacePath)
    return result
}

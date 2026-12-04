import { findEnabledProfileByName } from "@core/controller/file/getApiProfiles"
import type { ApiConfiguration } from "@shared/api"
import type { Mode } from "@shared/storage/types"

export function resolveProviderFromProfile(profileName?: string): string | undefined {
    return profileName ? findEnabledProfileByName(profileName)?.provider : undefined
}

export function resolveProvider(config: ApiConfiguration, mode: Mode): string | undefined {
    return resolveProviderFromProfile(mode === "plan" ? config.planModeProfile : config.actModeProfile)
}

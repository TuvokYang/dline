import type { ApiConfiguration } from "./api"

/**
 * The Settings layer that supplied one API configuration field.
 *
 * `remote` and `session` are process-wide overlays; `task`, `workspace` and
 * `global` are the persisted scopes, from most to least specific.
 */
export type ApiConfigurationScope = "task" | "session" | "remote" | "workspace" | "global"

/** An effective API configuration together with the layer that answered each field. */
export interface ResolvedApiConfiguration {
    configuration: ApiConfiguration
    /** Present only for fields a layer explicitly defines; an absent field kept its default. */
    sources: Partial<Record<keyof ApiConfiguration, ApiConfigurationScope>>
    /** True when the Task bound no Profile for the effective mode and the value was inherited. */
    usedFallback: boolean
}

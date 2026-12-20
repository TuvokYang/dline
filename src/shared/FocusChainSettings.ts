export interface FocusChainSettings {
    // Enable/disable the focus chain feature
    enabled: boolean
    /** Regular cadence, independent of the time since the last completion. */
    remindClineInterval: number
    progressRounds?: number
    progressMinutes?: number
    slowItemMinutes?: number
}

export const DEFAULT_FOCUS_CHAIN_SETTINGS: Required<FocusChainSettings> = {
    enabled: true,
    remindClineInterval: 6,
    progressRounds: 3,
    progressMinutes: 5,
    slowItemMinutes: 30,
}

export const FOCUS_LIMITS = {
    remindClineInterval: 10,
    progressRounds: 256,
    progressMinutes: 1440,
    slowItemMinutes: 1440,
} as const

export type FocusInterval = keyof typeof FOCUS_LIMITS

function validInterval(key: FocusInterval, value: number): boolean {
    return Number.isInteger(value) && value >= 1 && value <= FOCUS_LIMITS[key]
}

/** Undefined wire fields are not edits. Resolve old stored values without rewriting them on read. */
export function focusSettings(values?: Partial<FocusChainSettings>): Required<FocusChainSettings> {
    const resolved = { ...DEFAULT_FOCUS_CHAIN_SETTINGS, enabled: values?.enabled ?? DEFAULT_FOCUS_CHAIN_SETTINGS.enabled }
    for (const key of Object.keys(FOCUS_LIMITS) as FocusInterval[]) {
        const value = values?.[key]
        if (value !== undefined && validInterval(key, value)) resolved[key] = value
    }
    return resolved
}

export function focusPatch(values: Partial<FocusChainSettings>): Partial<FocusChainSettings> {
    const patch: Partial<FocusChainSettings> = {}
    if (values.enabled !== undefined) patch.enabled = values.enabled
    for (const key of Object.keys(FOCUS_LIMITS) as FocusInterval[]) {
        const value = values[key]
        if (value === undefined) continue
        if (!validInterval(key, value)) throw new Error(`Focus Chain ${key} must be an integer from 1 to ${FOCUS_LIMITS[key]}`)
        patch[key] = value
    }
    return patch
}

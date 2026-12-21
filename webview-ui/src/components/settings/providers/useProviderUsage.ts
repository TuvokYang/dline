import type { AccountUsageData } from "@shared/ExtensionMessage"
import { AccountUsageResetCreditRequest, type AccountUsageResetResult, ProviderUsageRequest } from "@shared/proto/dline/account"
import { protoToAccountUsage } from "@shared/proto-conversions/account-usage-conversion"
import { useCallback, useEffect, useRef, useState } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { AccountServiceClient } from "@/services/grpc-client"

export interface ProviderUsageState {
    readonly usage?: AccountUsageData
    readonly loading: boolean
    readonly refreshing: boolean
    readonly resetting: boolean
    readonly error?: string
    readonly resetError?: string
    readonly refresh: () => Promise<AccountUsageData | undefined>
    readonly consumeResetCredit: (creditId: string) => Promise<AccountUsageResetResult | undefined>
}

/** One stream per mounted view; scheduling and account identity belong to the host. */
export function useProviderUsage(profileId: string, enabled: boolean): ProviderUsageState {
    const { t } = useUiTranslation()
    const { accountUsage } = useExtensionState()
    const [reading, setReading] = useState<{ id: string; value?: AccountUsageData }>()
    const usage = reading?.id === profileId ? reading.value : accountUsage?.profileId === profileId ? accountUsage : undefined
    const [loading, setLoading] = useState(false)
    const [refreshing, setRefreshing] = useState(false)
    const [resetting, setResetting] = useState(false)
    const [error, setError] = useState<"settings.ui.usage.loadError">()
    const [resetError, setResetError] = useState<"settings.ui.usage.resetError">()
    const generation = useRef(0)
    const revision = useRef(0)

    useEffect(() => {
        const current = ++generation.current
        setReading(undefined)
        setError(undefined)
        setResetError(undefined)
        setLoading(false)
        setRefreshing(false)
        setResetting(false)
        if (!enabled || !profileId) return
        const failed = () => {
            if (generation.current === current) setError("settings.ui.usage.loadError")
        }
        let unsubscribe: (() => void) | undefined
        try {
            unsubscribe = AccountServiceClient.subscribeToProviderUsage(ProviderUsageRequest.create({ profileId }), {
                onResponse: (response) => {
                    if (generation.current !== current || (response.profileId && response.profileId !== profileId)) return
                    revision.current++
                    const value = response.profileId ? protoToAccountUsage(response) : undefined
                    setReading({ id: profileId, value })
                    if (value?.retrievedAt && !value.lastError) setError(undefined)
                },
                onError: failed,
                onComplete: failed,
            })
        } catch {
            failed()
        }
        return () => {
            generation.current++
            unsubscribe?.()
        }
    }, [enabled, profileId])

    const refresh = useCallback(async (): Promise<AccountUsageData | undefined> => {
        if (!enabled || !profileId || loading || refreshing) return undefined
        const current = generation.current
        const before = revision.current
        if (usage) setRefreshing(true)
        else setLoading(true)
        try {
            const response = await AccountServiceClient.getProviderUsage(ProviderUsageRequest.create({ profileId }))
            const next = protoToAccountUsage(response)
            if (generation.current !== current || next?.profileId !== profileId) return undefined
            if (revision.current === before) {
                setReading({ id: profileId, value: next })
                if (next.retrievedAt && !next.lastError) setError(undefined)
            }
            return next
        } catch {
            if (generation.current === current && revision.current === before) setError("settings.ui.usage.loadError")
            return undefined
        } finally {
            if (generation.current === current) {
                setLoading(false)
                setRefreshing(false)
            }
        }
    }, [enabled, profileId, loading, refreshing, usage])

    const consumeResetCredit = useCallback(
        async (creditId: string): Promise<AccountUsageResetResult | undefined> => {
            if (!enabled || resetting) return undefined
            const normalizedCreditId = creditId.trim()
            if (normalizedCreditId.length === 0) return undefined
            const current = generation.current
            const before = revision.current
            setResetError(undefined)
            setResetting(true)
            try {
                const result = await AccountServiceClient.consumeAccountUsageResetCredit(
                    AccountUsageResetCreditRequest.create({
                        profileId,
                        creditId: normalizedCreditId,
                    }),
                )
                if (generation.current !== current || profileId !== result.profileId) return undefined
                const value = protoToAccountUsage(result.usage)
                if (value?.profileId === profileId && revision.current === before) setReading({ id: profileId, value })
                return result
            } catch {
                if (generation.current === current) setResetError("settings.ui.usage.resetError")
                return undefined
            } finally {
                if (generation.current === current) setResetting(false)
            }
        },
        [enabled, profileId, resetting],
    )

    return {
        usage,
        loading,
        refreshing,
        resetting,
        error: error ? t(error) : undefined,
        resetError: resetError ? t(resetError) : undefined,
        refresh,
        consumeResetCredit,
    }
}

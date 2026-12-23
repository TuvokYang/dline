import { MODEL_LIST_TTL_MS } from "@shared/providers/model-list-ttl"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { ModelRefresh } from "../common/ModelRefreshButton"

interface RefreshInput<T> {
    key?: string
    /** Stable editor identity, deliberately independent of in-progress connection edits. */
    openKey?: string
    enabled?: boolean
    load: (force: boolean) => Promise<T>
    /** Use zero when the source decides freshness for every request. */
    ttlMs?: number
}

interface RefreshScope {
    readonly key?: string
    pending?: { readonly force: boolean }
    fetchedAt?: number
}

interface RefreshState<T> {
    scope: RefreshScope
    manual: boolean
    loading: boolean
    value?: T
    error?: Error
}

export function useModelRefresh<T>({ key, openKey, enabled = true, load, ttlMs = MODEL_LIST_TTL_MS }: RefreshInput<T>) {
    const scope = useMemo<RefreshScope>(() => ({ key }), [key])
    const current = useRef({ scope, load })
    current.current = { scope, load }
    const [state, setState] = useState<RefreshState<T>>()

    const request = useCallback(
        (force: boolean) => {
            const { load } = current.current
            const fresh = scope.fetchedAt !== undefined && Date.now() - scope.fetchedAt < ttlMs
            if (!enabled || current.current.scope !== scope || (!force && fresh)) return
            // A silent freshness check may still be reading disk. Send the explicit
            // intent to the source, which can join an actual network request.
            if (scope.pending && (!force || scope.pending.force || ttlMs > 0)) return

            const attempt = { force }
            scope.pending = attempt
            const update = (patch: Omit<RefreshState<T>, "scope" | "manual">) => {
                if (current.current.scope !== scope || scope.pending !== attempt) return
                setState((previous) => ({
                    ...(previous?.scope === scope ? previous : undefined),
                    ...patch,
                    scope,
                    manual: force,
                }))
            }
            if (force || ttlMs > 0) update({ loading: true, error: undefined })
            void Promise.resolve()
                .then(() => load(force))
                .then((value) => {
                    if (scope.pending !== attempt) return
                    scope.fetchedAt = Date.now()
                    update({ value, loading: false, error: undefined })
                })
                .catch((cause: unknown) => {
                    update({ loading: false, error: cause instanceof Error ? cause : new Error(String(cause)) })
                })
                .finally(() => {
                    if (scope.pending === attempt) scope.pending = undefined
                })
        },
        [enabled, scope, ttlMs],
    )

    const opened = useRef<string | undefined>(undefined)
    useEffect(() => {
        if (!enabled || openKey === undefined) {
            opened.current = undefined
        } else if (opened.current !== openKey) {
            opened.current = openKey
            request(false)
        }
    }, [enabled, openKey, request])

    const active = state?.scope === scope ? state : undefined
    const modelRefresh: ModelRefresh = {
        onOpen: useCallback(() => request(false), [request]),
        onRefresh: useCallback(() => request(true), [request]),
        refreshing: active?.loading ?? false,
    }
    return { modelRefresh, value: active?.value, error: active?.error, manual: active?.manual === true }
}

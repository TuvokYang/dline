import {
    OpenAiCodexBrowserOpenStatus,
    OpenAiCodexFlowStatus,
    type XaiGrokAccount,
    type XaiGrokAuthFlow,
    XaiGrokAuthStatus,
    type XaiGrokAuthStatusResponse,
} from "@shared/proto/dline/account"
import { useCallback, useEffect, useRef, useState } from "react"
import type { en } from "@/i18n/locales/settings/auth.en"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { AccountServiceClient } from "@/services/grpc-client"

export type XaiGrokOAuthDialogPhase = "closed" | "starting" | "active" | "completing" | "timed-out" | "failed"

const STATUS_FAILURE_TOLERANCE = 3

export interface XaiGrokOAuthDialogState {
    phase: XaiGrokOAuthDialogPhase
    flow?: XaiGrokAuthFlow
}

export function isXaiGrokAuthenticated(status: XaiGrokAuthStatus): boolean {
    return (
        status === XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_AUTHENTICATED ||
        status === XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_REFRESHABLE_EXPIRED
    )
}

export function useXaiGrokOAuthFlow(profileId: string) {
    const { t } = useUiTranslation()
    const [status, setStatus] = useState(XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_UNSPECIFIED)
    const [account, setAccount] = useState<XaiGrokAccount>()
    const [dialog, setDialog] = useState<XaiGrokOAuthDialogState>({ phase: "closed" })
    const [statusError, setStatusError] = useState<"settings.ui.auth.statusError">()
    const [actionError, setActionError] =
        useState<
            keyof Pick<
                typeof en,
                | "settings.ui.auth.timeoutError"
                | "settings.ui.auth.failedError"
                | "settings.ui.auth.grokStartError"
                | "settings.ui.auth.grokFinishError"
                | "settings.ui.auth.cancelError"
                | "settings.ui.auth.signOutError"
            >
        >()
    const [busy, setBusy] = useState(false)
    const statusFailureCountRef = useRef(0)
    const flowRef = useRef<XaiGrokAuthFlow>()
    const ignoredFlowIdsRef = useRef(new Set<string>())
    const mountedRef = useRef(false)
    const profileIdRef = useRef(profileId)
    const lifecycleEpochRef = useRef(0)
    const statusSequenceRef = useRef(0)
    profileIdRef.current = profileId

    const invalidatePendingResponses = useCallback(() => {
        statusSequenceRef.current += 1
        lifecycleEpochRef.current += 1
        return lifecycleEpochRef.current
    }, [])

    const isCurrent = useCallback(
        (targetProfileId: string, epoch: number) =>
            mountedRef.current && profileIdRef.current === targetProfileId && lifecycleEpochRef.current === epoch,
        [],
    )

    useEffect(() => {
        mountedRef.current = true
        return () => {
            mountedRef.current = false
            invalidatePendingResponses()
            const flow = flowRef.current
            flowRef.current = undefined
            if (flow) {
                void AccountServiceClient.cancelXaiGrokSignIn({ profileId: flow.profileId, flowId: flow.flowId }).catch(
                    () => undefined,
                )
            }
        }
    }, [invalidatePendingResponses, profileId])

    const setClosed = useCallback(() => {
        flowRef.current = undefined
        setDialog({ phase: "closed" })
        setActionError(undefined)
    }, [])

    const applyStatus = useCallback(
        (response: XaiGrokAuthStatusResponse) => {
            if (response.profileId !== profileId) return
            statusFailureCountRef.current = 0
            setStatus(response.status)
            setAccount(response.account)
            setStatusError(undefined)
            const currentFlow = flowRef.current
            const outcome = response.lastFlowOutcome
            if (currentFlow && outcome?.flowId === currentFlow.flowId) {
                if (outcome.status === OpenAiCodexFlowStatus.OPEN_AI_CODEX_FLOW_STATUS_COMPLETED) {
                    setClosed()
                    return
                }
                if (outcome.status === OpenAiCodexFlowStatus.OPEN_AI_CODEX_FLOW_STATUS_TIMED_OUT) {
                    setActionError("settings.ui.auth.timeoutError")
                    setDialog({ phase: "timed-out", flow: currentFlow })
                    return
                }
                if (outcome.status === OpenAiCodexFlowStatus.OPEN_AI_CODEX_FLOW_STATUS_FAILED) {
                    flowRef.current = undefined
                    setActionError("settings.ui.auth.failedError")
                    setDialog({ phase: "failed" })
                    return
                }
                if (outcome.status === OpenAiCodexFlowStatus.OPEN_AI_CODEX_FLOW_STATUS_CANCELLED) {
                    setClosed()
                    return
                }
            }
            const activeFlow = response.activeFlow
            if (activeFlow?.profileId === profileId && activeFlow.flowId && !ignoredFlowIdsRef.current.has(activeFlow.flowId)) {
                flowRef.current = activeFlow
                setDialog((current) =>
                    current.phase === "completing" && current.flow?.flowId === activeFlow.flowId
                        ? current
                        : { phase: "active", flow: activeFlow },
                )
                return
            }
            if (isXaiGrokAuthenticated(response.status)) setClosed()
        },
        [profileId, setClosed],
    )

    const refreshStatus = useCallback(async () => {
        const targetProfileId = profileId
        const epoch = lifecycleEpochRef.current
        const sequence = ++statusSequenceRef.current
        try {
            const response = await AccountServiceClient.getXaiGrokAuthStatus({ profileId: targetProfileId })
            if (isCurrent(targetProfileId, epoch) && statusSequenceRef.current === sequence) applyStatus(response)
        } catch {
            if (!isCurrent(targetProfileId, epoch) || statusSequenceRef.current !== sequence) return
            statusFailureCountRef.current += 1
            if (statusFailureCountRef.current >= STATUS_FAILURE_TOLERANCE) {
                setStatusError("settings.ui.auth.statusError")
            }
        }
    }, [applyStatus, isCurrent, profileId])

    useEffect(() => {
        ignoredFlowIdsRef.current.clear()
        statusFailureCountRef.current = 0
        setBusy(false)
        setStatus(XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_UNSPECIFIED)
        setAccount(undefined)
        setClosed()
        setStatusError(undefined)
        void refreshStatus()
    }, [refreshStatus, setClosed])

    useEffect(() => {
        const active = dialog.phase === "active" || dialog.phase === "completing"
        const timer = setInterval(() => void refreshStatus(), active ? 1_000 : 5_000)
        return () => clearInterval(timer)
    }, [dialog.phase, refreshStatus])

    const start = useCallback(async () => {
        const targetProfileId = profileId
        const epoch = invalidatePendingResponses()
        ignoredFlowIdsRef.current.clear()
        flowRef.current = undefined
        setBusy(true)
        setActionError(undefined)
        setDialog({ phase: "starting" })
        try {
            const flow = await AccountServiceClient.startXaiGrokSignIn({ profileId: targetProfileId })
            if (!isCurrent(targetProfileId, epoch)) {
                if (flow.profileId && flow.flowId) {
                    void AccountServiceClient.cancelXaiGrokSignIn({ profileId: flow.profileId, flowId: flow.flowId }).catch(
                        () => undefined,
                    )
                }
                return
            }
            if (flow.profileId !== targetProfileId || !flow.flowId || !flow.authorizationUrl) {
                throw new Error("Unexpected Grok Subscription OAuth response.")
            }
            flowRef.current = flow
            setDialog({ phase: "active", flow })
        } catch {
            if (!isCurrent(targetProfileId, epoch)) return
            flowRef.current = undefined
            setActionError("settings.ui.auth.grokStartError")
            setDialog({ phase: "failed" })
        } finally {
            if (isCurrent(targetProfileId, epoch)) setBusy(false)
        }
    }, [invalidatePendingResponses, isCurrent, profileId])

    const complete = useCallback(
        async (pastedValue: string) => {
            const flow = flowRef.current
            if (!flow || Date.now() >= flow.expiresAtMs) {
                setDialog({ phase: "timed-out", flow })
                setActionError("settings.ui.auth.timeoutError")
                return
            }
            const targetProfileId = flow.profileId
            const epoch = invalidatePendingResponses()
            setBusy(true)
            setActionError(undefined)
            setDialog({ phase: "completing", flow })
            try {
                const response = await AccountServiceClient.completeXaiGrokSignIn({
                    profileId: targetProfileId,
                    flowId: flow.flowId,
                    pastedValue,
                })
                if (isCurrent(targetProfileId, epoch)) applyStatus(response)
            } catch {
                if (!isCurrent(targetProfileId, epoch)) return
                // Reconcile against authoritative backend status before surfacing an error:
                // loopback completion or a post-persist RPC error may have already signed in.
                let latest: XaiGrokAuthStatusResponse | undefined
                try {
                    latest = await AccountServiceClient.getXaiGrokAuthStatus({ profileId: targetProfileId })
                } catch {
                    latest = undefined
                }
                if (!isCurrent(targetProfileId, epoch)) return
                if (latest && latest.profileId === targetProfileId) {
                    const outcome = latest.lastFlowOutcome
                    const flowEnded =
                        outcome?.flowId === flow.flowId &&
                        (outcome.status === OpenAiCodexFlowStatus.OPEN_AI_CODEX_FLOW_STATUS_COMPLETED ||
                            outcome.status === OpenAiCodexFlowStatus.OPEN_AI_CODEX_FLOW_STATUS_TIMED_OUT ||
                            outcome.status === OpenAiCodexFlowStatus.OPEN_AI_CODEX_FLOW_STATUS_FAILED ||
                            outcome.status === OpenAiCodexFlowStatus.OPEN_AI_CODEX_FLOW_STATUS_CANCELLED)
                    if (isXaiGrokAuthenticated(latest.status) || flowEnded) {
                        applyStatus(latest)
                        return
                    }
                    if (latest.activeFlow?.flowId === flow.flowId) {
                        flowRef.current = latest.activeFlow
                    }
                }
                const currentFlow = flowRef.current ?? flow
                if (Date.now() >= currentFlow.expiresAtMs) {
                    setDialog({ phase: "timed-out", flow: currentFlow })
                    setActionError("settings.ui.auth.timeoutError")
                } else {
                    setDialog({ phase: "active", flow: currentFlow })
                    setActionError("settings.ui.auth.grokFinishError")
                }
            } finally {
                if (isCurrent(targetProfileId, epoch)) setBusy(false)
            }
        },
        [applyStatus, invalidatePendingResponses, isCurrent],
    )

    const reopenBrowser = useCallback(async () => {
        const flow = flowRef.current
        if (!flow) return OpenAiCodexBrowserOpenStatus.OPEN_AI_CODEX_BROWSER_OPEN_STATUS_FAILED
        const targetProfileId = flow.profileId
        const epoch = lifecycleEpochRef.current
        statusSequenceRef.current += 1
        try {
            const refreshed = await AccountServiceClient.reopenXaiGrokSignIn({
                profileId: targetProfileId,
                flowId: flow.flowId,
            })
            if (!isCurrent(targetProfileId, epoch)) return refreshed.browserOpenStatus
            statusSequenceRef.current += 1
            if (refreshed.profileId === targetProfileId && refreshed.flowId === flow.flowId && refreshed.expiresAtMs > 0) {
                flowRef.current = refreshed
                setDialog((current) => {
                    if (current.phase === "closed") return current
                    const nextPhase = current.phase === "completing" ? "completing" : "active"
                    return { phase: nextPhase, flow: refreshed }
                })
            }
            return refreshed.browserOpenStatus
        } catch {
            if (isCurrent(targetProfileId, epoch)) {
                try {
                    const latest = await AccountServiceClient.getXaiGrokAuthStatus({ profileId: targetProfileId })
                    if (isCurrent(targetProfileId, epoch) && latest.profileId === targetProfileId) {
                        const ended = latest.lastFlowOutcome?.flowId === flow.flowId
                        if (isXaiGrokAuthenticated(latest.status) || ended) {
                            applyStatus(latest)
                            return OpenAiCodexBrowserOpenStatus.OPEN_AI_CODEX_BROWSER_OPEN_STATUS_OPENED
                        }
                    }
                } catch {
                    // Fall through so the dialog surfaces the browser error.
                }
            }
            throw new Error("Could not reopen browser")
        }
    }, [applyStatus, isCurrent])

    const cancel = useCallback(async () => {
        const flow = flowRef.current
        if (flow) ignoredFlowIdsRef.current.add(flow.flowId)
        const targetProfileId = flow?.profileId ?? profileId
        const epoch = invalidatePendingResponses()
        setClosed()
        if (!flow) return
        try {
            await AccountServiceClient.cancelXaiGrokSignIn({ profileId: targetProfileId, flowId: flow.flowId })
            if (isCurrent(targetProfileId, epoch)) await refreshStatus()
        } catch {
            if (!isCurrent(targetProfileId, epoch)) return
            ignoredFlowIdsRef.current.delete(flow.flowId)
            setActionError("settings.ui.auth.cancelError")
            await refreshStatus()
        }
    }, [invalidatePendingResponses, isCurrent, profileId, refreshStatus, setClosed])

    const signOut = useCallback(async () => {
        const targetProfileId = profileId
        const epoch = invalidatePendingResponses()
        setBusy(true)
        setActionError(undefined)
        try {
            await AccountServiceClient.signOutXaiGrokProfile({ profileId: targetProfileId })
            if (!isCurrent(targetProfileId, epoch)) return
            setClosed()
            setStatus(XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_MISSING)
            setAccount(undefined)
        } catch {
            if (isCurrent(targetProfileId, epoch)) setActionError("settings.ui.auth.signOutError")
        } finally {
            if (isCurrent(targetProfileId, epoch)) setBusy(false)
        }
    }, [invalidatePendingResponses, isCurrent, profileId, setClosed])

    const markTimedOut = useCallback(() => {
        const flow = flowRef.current
        if (!flow) return
        invalidatePendingResponses()
        setActionError("settings.ui.auth.timeoutError")
        setDialog({ phase: "timed-out", flow })
    }, [invalidatePendingResponses])

    return {
        status,
        account,
        dialog,
        statusError: statusError ? t(statusError) : undefined,
        actionError: actionError ? t(actionError) : undefined,
        busy,
        start,
        complete,
        reopenBrowser,
        cancel,
        signOut,
        markTimedOut,
    }
}

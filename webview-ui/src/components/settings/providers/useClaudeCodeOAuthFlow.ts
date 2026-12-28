import {
    type ClaudeCodeAuthFlow,
    ClaudeCodeAuthFlowRequest,
    ClaudeCodeAuthStatus,
    type ClaudeCodeAuthStatusResponse,
    ClaudeCodePastedValueRequest,
    ClaudeCodeProfileRequest,
    ClaudeCodeReopenSignInRequest,
    OpenAiCodexBrowserOpenStatus,
} from "@shared/proto/dline/account"
import { useCallback, useEffect, useRef, useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { AccountServiceClient } from "@/services/grpc-client"

export type ClaudeCodeOAuthDialogPhase = "idle" | "starting" | "active" | "completing" | "timed-out" | "failed"

export interface ClaudeCodeOAuthFlowState {
    phase: ClaudeCodeOAuthDialogPhase
    dialogOpen: boolean
    flow?: ClaudeCodeAuthFlow
    status: ClaudeCodeAuthStatus
    account?: ClaudeCodeAuthStatusResponse["account"]
    busy: boolean
    error?: string
    signIn: () => Promise<void>
    complete: (pastedValue: string) => Promise<void>
    reopenBrowser: (useManualUrl?: boolean) => Promise<OpenAiCodexBrowserOpenStatus>
    cancel: () => Promise<void>
    signOut: () => Promise<void>
    markTimedOut: () => void
}

const operationErrorKeys = {
    start: "settings.ui.auth.claudeStartError",
    complete: "settings.ui.auth.claudeCompleteError",
    signOut: "settings.ui.auth.claudeSignOutError",
} as const

type ClaudeCodeOAuthError = { operation: keyof typeof operationErrorKeys; diagnostic?: string }

function describeError(operation: ClaudeCodeOAuthError["operation"], error: unknown): ClaudeCodeOAuthError {
    return { operation, diagnostic: error instanceof Error && error.message ? error.message : undefined }
}

/**
 * Owns the Claude Code sign-in lifecycle for one Profile.
 *
 * The loopback callback can complete a flow without any further user action, so
 * the dialog also polls status while it is open rather than waiting only for a
 * pasted value.
 */
export function useClaudeCodeOAuthFlow(profileId: string): ClaudeCodeOAuthFlowState {
    const { t } = useUiTranslation()
    const [phase, setPhase] = useState<ClaudeCodeOAuthDialogPhase>("idle")
    const [flow, setFlow] = useState<ClaudeCodeAuthFlow>()
    const [status, setStatus] = useState<ClaudeCodeAuthStatus>(ClaudeCodeAuthStatus.CLAUDE_CODE_AUTH_STATUS_UNSPECIFIED)
    const [account, setAccount] = useState<ClaudeCodeAuthStatusResponse["account"]>()
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<ClaudeCodeOAuthError>()
    const mounted = useRef(true)

    useEffect(() => {
        mounted.current = true
        return () => {
            mounted.current = false
        }
    }, [])

    const refreshStatus = useCallback(async () => {
        if (!profileId) return undefined
        try {
            const response = await AccountServiceClient.getClaudeCodeAuthStatus(ClaudeCodeProfileRequest.create({ profileId }))
            if (!mounted.current) return response
            setStatus(response.status)
            setAccount(response.account)
            return response
        } catch {
            // A status read failure must not replace a real sign-in error.
            return undefined
        }
    }, [profileId])

    useEffect(() => {
        void refreshStatus()
    }, [refreshStatus])

    // While a flow is open the loopback server may complete it silently, so the
    // dialog observes the authenticated transition instead of assuming a paste.
    useEffect(() => {
        if (phase !== "active") return
        const timer = setInterval(async () => {
            const response = await refreshStatus()
            if (!response || !mounted.current) return
            if (response.status === ClaudeCodeAuthStatus.CLAUDE_CODE_AUTH_STATUS_AUTHENTICATED) {
                setPhase("idle")
                setFlow(undefined)
            }
        }, 2_000)
        return () => clearInterval(timer)
    }, [phase, refreshStatus])

    const signIn = useCallback(async () => {
        setBusy(true)
        setError(undefined)
        setPhase("starting")
        try {
            const started = await AccountServiceClient.startClaudeCodeSignIn(ClaudeCodeProfileRequest.create({ profileId }))
            if (!mounted.current) return
            setFlow(started)
            setPhase("active")
        } catch (caught) {
            if (!mounted.current) return
            setError(describeError("start", caught))
            setPhase("failed")
        } finally {
            if (mounted.current) setBusy(false)
        }
    }, [profileId])

    const complete = useCallback(
        async (pastedValue: string) => {
            if (!flow) return
            setBusy(true)
            setError(undefined)
            setPhase("completing")
            try {
                const response = await AccountServiceClient.completeClaudeCodeSignIn(
                    ClaudeCodePastedValueRequest.create({ profileId, flowId: flow.flowId, pastedValue }),
                )
                if (!mounted.current) return
                setStatus(response.status)
                setAccount(response.account)
                setFlow(undefined)
                setPhase("idle")
            } catch (caught) {
                if (!mounted.current) return
                const latest = await refreshStatus()
                if (!mounted.current) return
                if (latest?.status === ClaudeCodeAuthStatus.CLAUDE_CODE_AUTH_STATUS_AUTHENTICATED) {
                    setFlow(undefined)
                    setPhase("idle")
                    setError(undefined)
                    return
                }
                setError(describeError("complete", caught))
                setPhase("active")
            } finally {
                if (mounted.current) setBusy(false)
            }
        },
        [flow, profileId, refreshStatus],
    )

    const reopenBrowser = useCallback(
        async (useManualUrl = false) => {
            if (!flow) return OpenAiCodexBrowserOpenStatus.OPEN_AI_CODEX_BROWSER_OPEN_STATUS_FAILED
            try {
                const refreshed = await AccountServiceClient.reopenClaudeCodeSignIn(
                    ClaudeCodeReopenSignInRequest.create({ profileId, flowId: flow.flowId, useManualUrl }),
                )
                if (!mounted.current) return refreshed.browserOpenStatus
                if (refreshed.flowId === flow.flowId && refreshed.expiresAtMs > 0) {
                    setFlow(refreshed)
                }
                return refreshed.browserOpenStatus
            } catch {
                const latest = await refreshStatus()
                if (mounted.current && latest?.status === ClaudeCodeAuthStatus.CLAUDE_CODE_AUTH_STATUS_AUTHENTICATED) {
                    setFlow(undefined)
                    setPhase("idle")
                    setError(undefined)
                    return OpenAiCodexBrowserOpenStatus.OPEN_AI_CODEX_BROWSER_OPEN_STATUS_OPENED
                }
                throw new Error("Could not reopen browser")
            }
        },
        [flow, profileId, refreshStatus],
    )

    const cancel = useCallback(async () => {
        setBusy(true)
        try {
            await AccountServiceClient.cancelClaudeCodeSignIn(
                ClaudeCodeAuthFlowRequest.create({ profileId, flowId: flow?.flowId ?? "" }),
            )
        } catch {
            // Cancelling an already-ended flow is not an error worth surfacing.
        } finally {
            if (mounted.current) {
                setFlow(undefined)
                setPhase("idle")
                setError(undefined)
                setBusy(false)
            }
            await refreshStatus()
        }
    }, [flow, profileId, refreshStatus])

    const signOut = useCallback(async () => {
        setBusy(true)
        setError(undefined)
        try {
            await AccountServiceClient.signOutClaudeCodeProfile(ClaudeCodeProfileRequest.create({ profileId }))
            if (!mounted.current) return
            setAccount(undefined)
            setStatus(ClaudeCodeAuthStatus.CLAUDE_CODE_AUTH_STATUS_MISSING)
        } catch (caught) {
            if (mounted.current) setError(describeError("signOut", caught))
        } finally {
            if (mounted.current) setBusy(false)
        }
    }, [profileId])

    const markTimedOut = useCallback(() => setPhase("timed-out"), [])

    return {
        phase,
        dialogOpen: phase !== "idle",
        flow,
        status,
        account,
        busy,
        error: error ? t(operationErrorKeys[error.operation], { diagnostic: error.diagnostic ?? "" }) : undefined,
        signIn,
        complete,
        reopenBrowser,
        cancel,
        signOut,
        markTimedOut,
    }
}

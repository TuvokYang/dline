import { XaiGrokAuthStatus } from "@shared/proto/dline/account"
import { CheckCircle2Icon, CircleDashedIcon, LoaderIcon, TriangleAlertIcon } from "lucide-react"
import { type ReactNode, useEffect } from "react"
import type { UiTranslator } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ProfileActionRow, ProfileNotice, ProfileSection } from "../profile-ui"
import { ProviderUsage } from "./ProviderUsage"
import { isXaiGrokAuthenticated, useXaiGrokOAuthFlow } from "./useXaiGrokOAuthFlow"
import { XaiGrokOAuthDialog } from "./XaiGrokOAuthDialog"

const BUTTON_BASE_CLASS =
    "min-h-7 cursor-pointer rounded-xs border px-3 text-sm font-medium shadow-sm transition-colors disabled:cursor-default disabled:opacity-50"
const PRIMARY_BUTTON_CLASS = `${BUTTON_BASE_CLASS} border-button-background bg-button-background text-button-foreground hover:bg-button-background-hover disabled:hover:bg-button-background`
const DANGER_BUTTON_CLASS = `${BUTTON_BASE_CLASS} border-error/70 bg-error/15 text-error hover:bg-error/25 disabled:hover:bg-error/15`

type StatusSeverity = "normal" | "attention"

interface StatusPresentation {
    label: string
    severity: StatusSeverity
    guidance?: string
}

function statusPresentation(status: XaiGrokAuthStatus, t: UiTranslator): StatusPresentation {
    switch (status) {
        case XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_AUTHENTICATED:
            return { label: t("settings.ui.auth.signedIn"), severity: "normal" }
        case XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_REFRESHABLE_EXPIRED:
            return { label: t("settings.ui.auth.refreshing"), severity: "normal" }
        case XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_MALFORMED:
            return {
                label: t("settings.ui.auth.invalid"),
                severity: "attention",
                guidance: t("settings.ui.auth.invalidHelp"),
            }
        case XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_REAUTHENTICATION_REQUIRED:
            return {
                label: t("settings.ui.auth.expired"),
                severity: "attention",
                guidance: t("settings.ui.auth.expiredHelp"),
            }
        case XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_MISSING:
            return { label: t("settings.ui.auth.notSignedIn"), severity: "normal" }
        default:
            return { label: t("settings.ui.auth.checking"), severity: "normal" }
    }
}

function formatAccountExpiry(expiresAtMs: number | undefined): string | undefined {
    if (expiresAtMs === undefined) return undefined
    const date = new Date(expiresAtMs)
    return Number.isNaN(date.getTime()) ? undefined : date.toLocaleString()
}

function statusIcon(status: XaiGrokAuthStatus, severity: StatusSeverity, checking: boolean): ReactNode {
    if (checking) return <LoaderIcon className="size-3.5 animate-spin" />
    if (severity === "attention") return <TriangleAlertIcon className="size-3.5 text-editor-warning-foreground" />
    if (isXaiGrokAuthenticated(status)) return <CheckCircle2Icon className="size-3.5 text-success" />
    return <CircleDashedIcon className="size-3.5" />
}

export function XaiGrokOAuthControl({
    profileId,
    onAuthenticatedChange,
}: {
    profileId: string
    onAuthenticatedChange?: (authenticated: boolean) => void
}) {
    const { t } = useUiTranslation()
    const flow = useXaiGrokOAuthFlow(profileId)
    const authenticated = isXaiGrokAuthenticated(flow.status)
    const presentation = statusPresentation(flow.status, t)
    const inProgress = flow.dialog.phase === "starting" || flow.dialog.phase === "active" || flow.dialog.phase === "completing"
    const checking = !inProgress && flow.status === XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_UNSPECIFIED
    const label = inProgress ? t("settings.ui.auth.signingIn") : presentation.label
    const actionsDisabled = flow.busy || inProgress
    const blockingError = flow.statusError ?? (flow.dialog.phase === "closed" ? flow.actionError : undefined)
    const accountName = flow.account?.displayName?.trim()
    const accountEmail = flow.account?.email?.trim()
    const accountType = flow.account?.accountType?.trim()
    const accountExpiry = formatAccountExpiry(flow.account?.expiresAtMs)

    useEffect(() => {
        onAuthenticatedChange?.(authenticated)
    }, [authenticated, onAuthenticatedChange])

    return (
        <ProfileSection aria-label={t("settings.ui.auth.account", { provider: "Grok" })}>
            <div className="min-w-0 rounded-xs border border-editor-widget-border/60 bg-toolbar-hover/20 p-2">
                <ProfileActionRow className="justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5 text-xs text-description">
                        <span aria-hidden="true" className="flex shrink-0 items-center">
                            {statusIcon(flow.status, presentation.severity, checking || inProgress)}
                        </span>
                        <span className="truncate">
                            {t("settings.ui.auth.providerStatus", { provider: "Grok", status: label })}
                        </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                        <button
                            className={PRIMARY_BUTTON_CLASS}
                            disabled={actionsDisabled}
                            onClick={() => void flow.start()}
                            type="button">
                            {authenticated ? t("settings.ui.auth.signInAgain") : t("settings.ui.auth.signIn")}
                        </button>
                        {authenticated ? (
                            <button
                                className={DANGER_BUTTON_CLASS}
                                disabled={actionsDisabled}
                                onClick={() => void flow.signOut()}
                                type="button">
                                {t("settings.ui.auth.signOut")}
                            </button>
                        ) : null}
                    </span>
                </ProfileActionRow>
                {authenticated ? (
                    <div
                        aria-label={t("settings.ui.auth.signedInAccount", { provider: "Grok" })}
                        className="mt-2 min-w-0 border-t border-editor-widget-border/50 pt-2 text-xs text-description"
                        role="group">
                        <div className="flex min-w-0 items-center gap-2">
                            <span className="truncate font-medium text-foreground">
                                {accountName ?? accountEmail ?? t("settings.ui.auth.account", { provider: "Grok" })}
                            </span>
                            {accountType ? (
                                <span className="shrink-0 rounded-full border border-editor-widget-border bg-toolbar-hover/50 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                                    {accountType}
                                </span>
                            ) : null}
                        </div>
                        {accountEmail && accountEmail !== accountName ? (
                            <div className="mt-0.5 truncate">{accountEmail}</div>
                        ) : null}
                        {accountExpiry ? (
                            <div className="mt-0.5 truncate">{t("settings.ui.auth.expires", { date: accountExpiry })}</div>
                        ) : null}
                        <ProviderUsage enabled profileId={profileId} />
                    </div>
                ) : null}
            </div>
            {presentation.severity === "attention" && !inProgress ? (
                <ProfileNotice variant="warning">{presentation.guidance}</ProfileNotice>
            ) : null}
            {blockingError ? <ProfileNotice variant="error">{blockingError}</ProfileNotice> : null}
            <XaiGrokOAuthDialog
                busy={flow.busy}
                error={flow.actionError}
                flow={flow.dialog.flow}
                onCancel={flow.cancel}
                onComplete={flow.complete}
                onReopenBrowser={flow.reopenBrowser}
                onRestart={flow.start}
                onTimedOut={flow.markTimedOut}
                open={flow.dialog.phase !== "closed"}
                phase={flow.dialog.phase}
            />
        </ProfileSection>
    )
}

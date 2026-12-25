import type { AccountUsageData, AccountUsageQuotaData } from "@/shared/ExtensionMessage"
import { fetch as proxyFetch } from "@/shared/net"
import { Logger } from "@/shared/services/Logger"
import { type XaiGrokCredentialContext, xaiGrokOAuthManager } from "./oauth"
import { buildXaiGrokProxyHeaders, resolveXaiGrokRuntimeConfig, type XaiGrokRuntimeConfig } from "./runtime-config"
import { formatXaiGrokPlanLabel } from "./strategy"

const DEFAULT_TIMEOUT_MS = 10_000
const WEEKLY_WINDOW_SECONDS = 7 * 24 * 60 * 60
const MONTHLY_WINDOW_SECONDS = 30 * 24 * 60 * 60
const SUPERGROK_MONTHLY_LIMIT_CENTS = 15_000
const SUPERGROK_HEAVY_MONTHLY_LIMIT_CENTS = 150_000

export interface XaiGrokUsageWindow {
    readonly type: "weekly" | "monthly" | "custom"
    readonly label: string
    readonly shortLabel?: string
    readonly usedPercent: number
    readonly windowSeconds: number
    readonly resetAt?: string
}

export interface XaiGrokUsageSnapshot {
    readonly planType?: string
    readonly windows: readonly XaiGrokUsageWindow[]
    readonly prepaidBalanceUsd?: number
    readonly limitReached?: boolean
    readonly allowed?: boolean
}

interface XaiGrokUsageCredentialProvider {
    getCredentialContext(profileId: string): Promise<XaiGrokCredentialContext | null>
    forceRefreshCredentialContext(profileId: string): Promise<XaiGrokCredentialContext | null>
}

export interface XaiGrokUsageClientOptions {
    readonly fetchImpl?: typeof proxyFetch
    readonly credentialProvider?: XaiGrokUsageCredentialProvider
    readonly runtimeConfig?: XaiGrokRuntimeConfig
    readonly timeoutMs?: number
}

export interface XaiGrokUsageRequestOptions {
    readonly signal?: AbortSignal
}

interface ParsedBillingConfig {
    readonly periodType?: "weekly" | "monthly" | "custom"
    readonly periodEnd?: string
    readonly creditUsagePercent?: number
    readonly monthlyLimitCents?: number
    readonly usedCents?: number
    readonly billingPeriodEnd?: string
    readonly prepaidBalanceUsd?: number
    readonly inferredPlan?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function optionalString(value: unknown): string | undefined {
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}

function optionalFiniteNumber(value: unknown): number | undefined {
    if (typeof value === "number" && Number.isFinite(value)) return value
    if (typeof value !== "string" || value.trim().length === 0) return undefined
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * Decode proto3 wrapper objects (`{ val: number }`) or bare numbers.
 * Empty `{}` represents zero in proto3 JSON serialization.
 */
function readNumericWrapper(value: unknown): number | undefined {
    if (value === undefined || value === null) return undefined
    if (isRecord(value)) {
        if ("val" in value) return optionalFiniteNumber(value.val)
        return Object.keys(value).length === 0 ? 0 : undefined
    }
    return optionalFiniteNumber(value)
}

function clampPercent(value: number): number {
    return Math.max(0, Math.min(100, value))
}

function normalizeIsoTimestamp(raw: unknown): string | undefined {
    const value = optionalString(raw)
    if (!value) return undefined
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined
}

function resolvePeriodType(raw: unknown): "weekly" | "monthly" | "custom" | undefined {
    const text = optionalString(raw)?.toLowerCase()
    if (!text) return undefined
    if (text.includes("weekly")) return "weekly"
    if (text.includes("monthly")) return "monthly"
    return "custom"
}

function inferPlanFromMonthlyLimitCents(cents: number | undefined): string | undefined {
    if (cents === undefined) return undefined
    const rounded = Math.round(cents)
    if (rounded === SUPERGROK_MONTHLY_LIMIT_CENTS) return "SuperGrok"
    if (rounded === SUPERGROK_HEAVY_MONTHLY_LIMIT_CENTS) return "SuperGrok Heavy"
    return undefined
}

export function parseXaiGrokBillingPayload(payload: unknown): ParsedBillingConfig | undefined {
    if (!isRecord(payload)) return undefined
    const config = isRecord(payload.config) ? payload.config : undefined
    if (!config) return undefined

    const currentPeriod = isRecord(config.currentPeriod) ? config.currentPeriod : undefined
    const periodType = resolvePeriodType(currentPeriod?.type)
    const periodEnd = normalizeIsoTimestamp(currentPeriod?.end)
    const creditUsagePercent = optionalFiniteNumber(config.creditUsagePercent)
    const monthlyLimitCents = readNumericWrapper(config.monthlyLimit)
    const usedCents = readNumericWrapper(config.used)
    const billingPeriodEnd = normalizeIsoTimestamp(config.billingPeriodEnd)
    // On `/v1/billing?format=credits`, prepaidBalance is dollar-denominated (`{ val: 12 }` = $12).
    const prepaidBalanceUsd = readNumericWrapper(config.prepaidBalance)
    const inferredPlan = inferPlanFromMonthlyLimitCents(monthlyLimitCents)

    return {
        ...(periodType ? { periodType } : {}),
        ...(periodEnd ? { periodEnd } : {}),
        ...(creditUsagePercent !== undefined ? { creditUsagePercent: clampPercent(creditUsagePercent) } : {}),
        ...(monthlyLimitCents !== undefined && monthlyLimitCents >= 0 ? { monthlyLimitCents } : {}),
        ...(usedCents !== undefined && usedCents >= 0 ? { usedCents } : {}),
        ...(billingPeriodEnd ? { billingPeriodEnd } : {}),
        ...(prepaidBalanceUsd !== undefined && prepaidBalanceUsd >= 0 ? { prepaidBalanceUsd } : {}),
        ...(inferredPlan ? { inferredPlan } : {}),
    }
}

export function parseXaiGrokSettingsPlan(payload: unknown): string | undefined {
    if (!isRecord(payload)) return undefined
    const display = optionalString(payload.subscription_tier_display) ?? optionalString(payload.subscriptionTierDisplay)
    if (display) return formatXaiGrokPlanLabel(display)
    const tier = optionalString(payload.subscription_tier) ?? optionalString(payload.subscriptionTier)
    return formatXaiGrokPlanLabel(tier)
}

export function mergeXaiGrokUsageSnapshot(input: {
    weekly?: ParsedBillingConfig
    monthly?: ParsedBillingConfig
    settingsPlan?: string
    credentialTier?: string
}): XaiGrokUsageSnapshot | undefined {
    const windows: XaiGrokUsageWindow[] = []

    const weekly = input.weekly
    if (weekly?.creditUsagePercent !== undefined) {
        const type = weekly.periodType ?? "weekly"
        windows.push({
            type,
            label: type === "monthly" ? "Monthly" : "7 day",
            shortLabel: type === "monthly" ? "1m" : "7d",
            usedPercent: weekly.creditUsagePercent,
            windowSeconds: type === "monthly" ? MONTHLY_WINDOW_SECONDS : WEEKLY_WINDOW_SECONDS,
            ...(weekly.periodEnd ? { resetAt: weekly.periodEnd } : {}),
        })
    }

    const monthly = input.monthly ?? (weekly?.monthlyLimitCents !== undefined ? weekly : undefined)
    if (
        monthly?.monthlyLimitCents !== undefined &&
        monthly.monthlyLimitCents > 0 &&
        monthly.usedCents !== undefined &&
        !windows.some((window) => window.type === "monthly")
    ) {
        const includedUsed = Math.min(monthly.usedCents, monthly.monthlyLimitCents)
        windows.push({
            type: "monthly",
            label: "Monthly",
            shortLabel: "1m",
            usedPercent: clampPercent((includedUsed / monthly.monthlyLimitCents) * 100),
            windowSeconds: MONTHLY_WINDOW_SECONDS,
            ...(monthly.billingPeriodEnd ? { resetAt: monthly.billingPeriodEnd } : {}),
        })
    }

    const prepaidBalanceUsd = weekly?.prepaidBalanceUsd ?? monthly?.prepaidBalanceUsd
    const planType =
        formatXaiGrokPlanLabel(input.settingsPlan) ??
        monthly?.inferredPlan ??
        weekly?.inferredPlan ??
        formatXaiGrokPlanLabel(input.credentialTier)

    if (windows.length === 0 && prepaidBalanceUsd === undefined && !planType) {
        return undefined
    }

    const limitReached = windows.length > 0 ? windows.some((window) => window.usedPercent >= 100) : undefined
    return {
        ...(planType ? { planType } : {}),
        windows,
        ...(prepaidBalanceUsd !== undefined ? { prepaidBalanceUsd } : {}),
        ...(limitReached !== undefined ? { limitReached, allowed: !limitReached } : {}),
    }
}

export function toXaiGrokAccountUsage(snapshot: XaiGrokUsageSnapshot | undefined): AccountUsageData | undefined {
    if (!snapshot) return undefined
    const quotas: AccountUsageQuotaData[] = snapshot.windows.map((window) => ({
        type: window.type,
        label: window.label,
        ...(window.shortLabel ? { shortLabel: window.shortLabel } : {}),
        used: window.usedPercent,
        limit: 100,
        windowSeconds: window.windowSeconds,
        ...(window.resetAt ? { resetAt: window.resetAt } : {}),
    }))
    if (quotas.length === 0 && snapshot.prepaidBalanceUsd === undefined) return undefined
    return {
        currency: snapshot.prepaidBalanceUsd === undefined ? "" : "USD",
        ...(snapshot.prepaidBalanceUsd !== undefined ? { remainingBalance: snapshot.prepaidBalanceUsd } : {}),
        ...(snapshot.planType ? { planType: snapshot.planType } : {}),
        ...(snapshot.allowed !== undefined ? { allowed: snapshot.allowed } : {}),
        ...(snapshot.limitReached !== undefined ? { limitReached: snapshot.limitReached } : {}),
        quotas,
        isAvailable: true,
    }
}

function createRequestSignal(externalSignal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    return externalSignal ? AbortSignal.any([externalSignal, timeoutSignal]) : timeoutSignal
}

export class XaiGrokUsageClient {
    private readonly fetchImpl: typeof proxyFetch
    private readonly credentialProvider: XaiGrokUsageCredentialProvider
    private readonly runtimeConfig: XaiGrokRuntimeConfig
    private readonly timeoutMs: number

    constructor(options: XaiGrokUsageClientOptions = {}) {
        this.fetchImpl = options.fetchImpl ?? proxyFetch
        this.credentialProvider = options.credentialProvider ?? xaiGrokOAuthManager
        this.runtimeConfig = options.runtimeConfig ?? resolveXaiGrokRuntimeConfig()
        this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    }

    async getUsage(profileId: string, options: XaiGrokUsageRequestOptions = {}): Promise<XaiGrokUsageSnapshot | undefined> {
        const credential = await this.credentialProvider.getCredentialContext(profileId)
        if (!credential) return undefined

        const [weeklyResult, monthlyResult, settingsResult] = await Promise.allSettled([
            this.requestJson(profileId, credential, this.runtimeConfig.billingWeeklyUrl, options.signal),
            this.requestJson(profileId, credential, this.runtimeConfig.billingMonthlyUrl, options.signal),
            this.requestJson(profileId, credential, this.runtimeConfig.settingsUrl, options.signal),
        ])

        const weeklyPayload = weeklyResult.status === "fulfilled" ? weeklyResult.value : undefined
        const monthlyPayload = monthlyResult.status === "fulfilled" ? monthlyResult.value : undefined
        const settingsPayload = settingsResult.status === "fulfilled" ? settingsResult.value : undefined

        if (weeklyResult.status === "rejected" && monthlyResult.status === "rejected") {
            throw weeklyResult.reason
        }
        if (weeklyResult.status === "rejected") {
            Logger.debug("[XaiGrokUsage] Weekly billing probe failed; continuing with monthly billing data.")
        }
        if (monthlyResult.status === "rejected") {
            Logger.debug("[XaiGrokUsage] Monthly billing probe failed; continuing with weekly billing data.")
        }
        if (settingsResult.status === "rejected") {
            Logger.debug("[XaiGrokUsage] Settings probe failed; falling back to billing/JWT plan metadata.")
        }

        return mergeXaiGrokUsageSnapshot({
            weekly: parseXaiGrokBillingPayload(weeklyPayload),
            monthly: parseXaiGrokBillingPayload(monthlyPayload),
            settingsPlan: parseXaiGrokSettingsPlan(settingsPayload),
            credentialTier: credential.accountType,
        })
    }

    private async requestJson(
        profileId: string,
        initialCredential: XaiGrokCredentialContext,
        url: string,
        signal?: AbortSignal,
    ): Promise<unknown> {
        let credential: XaiGrokCredentialContext | null = initialCredential
        for (let attempt = 0; attempt < 2; attempt++) {
            const response = await this.fetchImpl(url, {
                method: "GET",
                headers: {
                    Accept: "application/json",
                    ...buildXaiGrokProxyHeaders({
                        accessToken: credential.accessToken,
                        userId: credential.accountId,
                        cliVersion: this.runtimeConfig.cliVersion,
                        userAgent: this.runtimeConfig.userAgent,
                    }),
                },
                signal: createRequestSignal(signal, this.timeoutMs),
            })

            if (response.status === 401 && attempt === 0) {
                await response.body?.cancel().catch(() => undefined)
                credential = await this.credentialProvider.forceRefreshCredentialContext(profileId)
                if (!credential) return undefined
                continue
            }

            const bodyText = await response.text()
            if (!response.ok) {
                const error = new Error(`Grok Subscription usage request failed with status ${response.status}.`) as Error & {
                    status?: number
                }
                error.status = response.status
                throw error
            }
            if (!bodyText.trim()) return undefined
            return JSON.parse(bodyText)
        }
        return undefined
    }
}

export const xaiGrokUsageClient = new XaiGrokUsageClient()

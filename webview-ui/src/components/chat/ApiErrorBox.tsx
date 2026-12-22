import { StringRequest } from "@shared/proto/dline/common"
import { TriangleAlertIcon } from "lucide-react"
import type { ReactNode } from "react"
import { CopyButton } from "@/components/common/CopyButton"
import { englishUiTranslator, type UiTranslator } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { FileServiceClient } from "@/services/grpc-client"
import { formatLocalTimestamp } from "@/utils/format"
import { ClineError } from "../../../../src/services/error/ClineError"

interface ApiErrorDetails {
    status?: number
    code?: string
    message: string
    providerId?: string
    modelId?: string
    requestId?: string
    additionalDetails: Array<{ key: string; label: string; value: string; displayValue?: string }>
}

function readString(value: unknown): string | undefined {
    return typeof value === "string" && value.trim().length > 0 ? value : undefined
}

function readNumber(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
}

function parseSerializedError(value?: string): Record<string, unknown> | undefined {
    if (!value) return undefined
    try {
        const parsed: unknown = JSON.parse(value)
        return isRecord(parsed) ? parsed : undefined
    } catch {
        return undefined
    }
}

function readableErrorValue(value: unknown): string | undefined {
    const direct = primitiveDisplayValue(value)
    if (direct !== undefined) return direct
    if (!isRecord(value)) return undefined

    const message = readString(value.message)
    if (message) return message
    const detail = readableErrorValue(value.detail)
    if (detail) return detail

    try {
        return JSON.stringify(value)
    } catch {
        return undefined
    }
}

function displayLabel(key: string): string {
    return key
        .replaceAll(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replaceAll(/[_-]+/g, " ")
        .replace(/^./, (character) => character.toUpperCase())
}

function detailTestId(key: string): string {
    return key
        .replaceAll(/([a-z0-9])([A-Z])/g, "$1-$2")
        .replaceAll(/[^a-zA-Z0-9]+/g, "-")
        .replaceAll(/^-|-$/g, "")
        .toLowerCase()
}

const SENSITIVE_DETAIL_KEY = /(?:authorization|api.?key|token|secret|password|cookie)/i
const MAX_ADDITIONAL_DETAILS = 16

function writeApiErrorToClipboard(text: string): Promise<unknown> {
    return FileServiceClient.copyToClipboard(StringRequest.create({ value: text }))
}

function primitiveDisplayValue(value: unknown): string | undefined {
    if (typeof value === "string") return readString(value)
    if (typeof value === "number" && Number.isFinite(value)) return String(value)
    if (typeof value === "boolean") return String(value)
    if (Array.isArray(value)) {
        const items = value.map(primitiveDisplayValue)
        if (items.every((item): item is string => item !== undefined)) return items.join(", ")
    }
    return undefined
}

function collectAdditionalDetails(
    value: unknown,
    knownValues: ReadonlySet<string>,
    path: string[] = [],
    result: ApiErrorDetails["additionalDetails"] = [],
): ApiErrorDetails["additionalDetails"] {
    if (result.length >= MAX_ADDITIONAL_DETAILS) return result

    const displayValue = primitiveDisplayValue(value)
    if (displayValue !== undefined) {
        if (path.length === 0 || knownValues.has(displayValue)) return result
        const key = path.join("-")
        const resetAt = path[0] === "usageLimit" && path[1] === "resetAt" && typeof value === "string"
        result.push({
            key: detailTestId(key),
            label: path.map(displayLabel).join(" / "),
            value: displayValue,
            ...(resetAt ? { displayValue: formatLocalTimestamp(value) } : {}),
        })
        return result
    }

    if (!isRecord(value) || path.length >= 2) return result
    for (const [key, child] of Object.entries(value)) {
        if (result.length >= MAX_ADDITIONAL_DETAILS) break
        if (SENSITIVE_DETAIL_KEY.test(key)) continue
        collectAdditionalDetails(child, knownValues, [...path, key], result)
    }
    return result
}

/**
 * Parse the serialized provider error into the fields users need to act on it.
 *
 * The translator only reaches the fallback shown when a payload carries no
 * message at all. Diagnostic values stay raw for copying.
 */
export function parseApiErrorDetails(serializedError?: string, t: UiTranslator = englishUiTranslator): ApiErrorDetails {
    const directRecord = parseSerializedError(serializedError)
    const parsed = ClineError.parse(serializedError)
    const details: unknown =
        parsed?._error?.details ??
        directRecord?.details ??
        directRecord?.error ??
        (directRecord?.detail !== undefined ? { detail: directRecord.detail } : undefined)
    const detailRecord = isRecord(details) ? details : undefined
    const status = parsed?._error?.status ?? readNumber(directRecord?.status) ?? readNumber(detailRecord?.status)
    const code = readString(parsed?._error?.code) ?? readString(directRecord?.code) ?? readString(detailRecord?.code)
    const providerId =
        readString(parsed?.providerId) ?? readString(parsed?._error?.providerId) ?? readString(directRecord?.providerId)
    const modelId = readString(parsed?.modelId) ?? readString(parsed?._error?.modelId) ?? readString(directRecord?.modelId)
    const requestId = readString(parsed?._error?.request_id) ?? readString(directRecord?.request_id)
    const message =
        readString(detailRecord?.message) ??
        readableErrorValue(directRecord?.detail) ??
        readString(directRecord?.message) ??
        readString(parsed?._error?.message) ??
        readString(parsed?.message) ??
        readableErrorValue(directRecord) ??
        serializedError ??
        t("chatRows.errors.unknownApiError")
    const knownValues = new Set(
        [status, code, providerId, modelId, requestId, message].filter((value) => value !== undefined).map(String),
    )
    return {
        status,
        code,
        message,
        providerId,
        modelId,
        requestId,
        additionalDetails: collectAdditionalDetails(details ?? directRecord, knownValues),
    }
}

/**
 * Render one structured API error with an optional status section below it.
 *
 * `copyable` is the semantic control for the copy action; it no longer depends on
 * which title a caller chose, so translating the title cannot change behavior.
 */
export function ApiErrorBox({
    error,
    children,
    testId = "api-error-box",
    title,
    copyable = title === undefined,
    framed = true,
}: {
    error?: string
    children?: ReactNode
    testId?: string
    title?: string
    /** Show the copy action; defaults to the request-failed surface when no title is supplied. */
    copyable?: boolean
    framed?: boolean
}) {
    const { t } = useUiTranslation()
    const details = parseApiErrorDetails(error, t)
    const displayTitle = title ?? t("chatRows.errors.apiRequestFailed")
    const metadata = [
        { label: t("chatRows.errors.field.provider"), value: details.providerId, testId: `${testId}-provider` },
        { label: t("chatRows.errors.field.model"), value: details.modelId, testId: `${testId}-model` },
        { label: t("chatRows.errors.field.httpStatus"), value: details.status, testId: `${testId}-status` },
        { label: t("chatRows.errors.field.errorCode"), value: details.code, testId: `${testId}-code` },
        { label: t("chatRows.errors.field.requestId"), value: details.requestId, testId: `${testId}-request-id` },
    ].filter((field) => field.value !== undefined)
    const copyText = [
        displayTitle,
        "",
        details.message,
        ...(metadata.length > 0 ? ["", ...metadata.map((field) => `${field.label}: ${field.value}`)] : []),
        ...(details.additionalDetails.length > 0
            ? ["", t("chatRows.common.details"), ...details.additionalDetails.map((field) => `${field.label}: ${field.value}`)]
            : []),
    ].join("\n")
    return (
        <div
            className={cn(
                "flex min-h-0 flex-col overflow-hidden rounded-sm",
                framed ? "border border-error/50 bg-error/10" : "bg-foreground/5",
            )}
            data-testid={testId}>
            <div className="flex shrink-0 items-center justify-between gap-2 p-3 pb-0 text-error">
                <div className="flex min-w-0 items-center gap-2">
                    <TriangleAlertIcon className="size-3 shrink-0" />
                    <div className="font-medium text-xs">{displayTitle}</div>
                </div>
                {copyable && (
                    <CopyButton
                        ariaLabel={t("chatRows.common.copyError")}
                        className="shrink-0 text-error"
                        textToCopy={copyText}
                        writeText={writeApiErrorToClipboard}
                    />
                )}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-x-contain p-3">
                <div className="whitespace-pre-wrap break-words text-foreground text-xs" data-testid={`${testId}-message`}>
                    {details.message}
                </div>
                {metadata.length > 0 && (
                    <dl className="mt-3 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-2 border-error/30 border-t pt-3 text-xs">
                        {metadata.map((field) => (
                            <div className="contents" key={field.label}>
                                <dt className="text-description">{field.label}</dt>
                                <dd className="m-0 break-all font-mono text-foreground" data-testid={field.testId}>
                                    {field.value}
                                </dd>
                            </div>
                        ))}
                    </dl>
                )}
                {details.additionalDetails.length > 0 && (
                    <div className="mt-3 border-error/30 border-t pt-3 text-xs" data-testid={`${testId}-details`}>
                        <div className="font-medium text-foreground">{t("chatRows.common.details")}</div>
                        <dl className="mt-2 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-2">
                            {details.additionalDetails.map((field) => (
                                <div className="contents" key={`${field.key}:${field.label}`}>
                                    <dt className="text-description">{field.label}</dt>
                                    <dd
                                        className="m-0 whitespace-pre-wrap break-words text-foreground"
                                        data-testid={`${testId}-detail-${field.key}`}>
                                        {field.displayValue ?? field.value}
                                    </dd>
                                </div>
                            ))}
                        </dl>
                    </div>
                )}
            </div>
            {children && <div className="shrink-0 border-error/30 border-t bg-editor-background/30 px-3 py-2.5">{children}</div>}
        </div>
    )
}

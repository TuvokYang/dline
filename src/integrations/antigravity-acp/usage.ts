import type { ChildProcess } from "node:child_process"
import os from "node:os"
import type { AccountUsageData, AccountUsageQuotaData } from "@/shared/ExtensionMessage"
import { probeAntigravityBinary, spawnAntigravityProcess, terminateProcessTree } from "./binary"
import { sanitizeAcpText } from "./protocol-client"

const DEFAULT_USAGE_TIMEOUT_MS = 15_000
const FIVE_HOUR_SECONDS = 5 * 60 * 60
const SEVEN_DAY_SECONDS = 7 * 24 * 60 * 60

interface RawUsageBucket {
    readonly id?: unknown
    readonly name?: unknown
    readonly window?: unknown
    readonly remaining_fraction?: unknown
    readonly reset_time?: unknown
}

interface RawUsageGroup {
    readonly name?: unknown
    readonly description?: unknown
    readonly buckets?: unknown
}

type AntigravityUsageGroupKind = "gemini" | "third_party" | "other"

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function createAbortError(): Error {
    const error = new Error("Aborted")
    error.name = "AbortError"
    return error
}

function parseJsonPayload(stdout: string): Record<string, unknown> | undefined {
    const trimmed = stdout.trim()
    if (!trimmed) return undefined
    try {
        const parsed: unknown = JSON.parse(trimmed)
        return isRecord(parsed) ? parsed : undefined
    } catch {
        const firstBrace = trimmed.indexOf("{")
        const lastBrace = trimmed.lastIndexOf("}")
        if (firstBrace < 0 || lastBrace <= firstBrace) {
            return undefined
        }
        try {
            const parsed: unknown = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1))
            return isRecord(parsed) ? parsed : undefined
        } catch {
            return undefined
        }
    }
}

function classifyAntigravityModelGroup(modelId: string | undefined): "gemini" | "third_party" | undefined {
    const trimmed = modelId?.trim().toLowerCase() ?? ""
    if (!trimmed || trimmed === "default") {
        return undefined
    }
    if (/(claude|gpt|sonnet|opus|haiku|^o[134]\b)/i.test(trimmed)) {
        return "third_party"
    }
    if (/(gemini|orchestrator)/i.test(trimmed)) {
        return "gemini"
    }
    return undefined
}

function classifyUsageGroup(group: RawUsageGroup): AntigravityUsageGroupKind {
    const name = typeof group.name === "string" ? group.name : ""
    const bucketIds = Array.isArray(group.buckets)
        ? group.buckets.map((bucket) => (isRecord(bucket) && typeof bucket.id === "string" ? bucket.id : "")).join(" ")
        : ""
    if (/claude|gpt/i.test(name) || /(?:^|\s)3p-/i.test(bucketIds)) {
        return "third_party"
    }
    if (/gemini/i.test(name) || /(?:^|\s)gemini-/i.test(bucketIds)) {
        return "gemini"
    }
    return "other"
}

function displayPrefixForGroup(kind: AntigravityUsageGroupKind, rawName: unknown): string {
    if (kind === "gemini") return "Gemini"
    if (kind === "third_party") return "Claude/GPT"
    return typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : "Antigravity"
}

function shortPrefixForGroup(kind: AntigravityUsageGroupKind, displayPrefix: string): string {
    if (kind === "third_party") return "Claude"
    return displayPrefix
}

function bucketSortWeight(bucket: RawUsageBucket): number {
    const win = typeof bucket.window === "string" ? bucket.window.trim().toLowerCase() : ""
    if (win === "5h") return 0
    if (win === "weekly") return 1
    return 2
}

/**
 * Parse `agy usage --json` stdout into Dline's shared `AccountUsageData` structure,
 * scoping to the selected model's quota group when known.
 */
export function parseAntigravityUsageOutput(stdout: string, modelId?: string): AccountUsageData | undefined {
    const payload = parseJsonPayload(stdout)
    if (!payload) return undefined
    if (typeof payload.status === "string" && payload.status.toUpperCase() !== "SUCCESS") {
        return undefined
    }
    const command = isRecord(payload.command) ? payload.command : undefined
    const data = isRecord(command?.data) ? command.data : undefined
    const rawGroups = Array.isArray(data?.groups) ? data.groups : undefined
    if (!rawGroups || rawGroups.length === 0) {
        return undefined
    }

    const parsedGroups: Array<{ kind: AntigravityUsageGroupKind; raw: RawUsageGroup }> = []
    for (const entry of rawGroups) {
        if (!isRecord(entry) || !Array.isArray(entry.buckets)) continue
        const group = entry as RawUsageGroup
        parsedGroups.push({ kind: classifyUsageGroup(group), raw: group })
    }
    if (parsedGroups.length === 0) {
        return undefined
    }

    const targetKind = classifyAntigravityModelGroup(modelId)
    const matchedGroups = targetKind ? parsedGroups.filter((group) => group.kind === targetKind) : []
    const selectedGroups = matchedGroups.length > 0 ? matchedGroups : parsedGroups
    const singleGroupMode = selectedGroups.length === 1

    const quotas: AccountUsageQuotaData[] = []
    for (const group of selectedGroups) {
        const displayPrefix = displayPrefixForGroup(group.kind, group.raw.name)
        const shortPrefix = shortPrefixForGroup(group.kind, displayPrefix)
        const buckets = (group.raw.buckets as unknown[])
            .filter((entry): entry is RawUsageBucket => isRecord(entry))
            .slice()
            .sort((left, right) => bucketSortWeight(left) - bucketSortWeight(right))

        for (const bucket of buckets) {
            if (typeof bucket.remaining_fraction !== "number" || !Number.isFinite(bucket.remaining_fraction)) {
                continue
            }
            const remaining = Math.max(0, Math.min(1, bucket.remaining_fraction))
            const used = Math.round((1 - remaining) * 10_000) / 100
            const rawWindow = typeof bucket.window === "string" ? bucket.window.trim().toLowerCase() : ""
            const resetAt =
                typeof bucket.reset_time === "string" && bucket.reset_time.trim().length > 0
                    ? bucket.reset_time.trim()
                    : undefined

            if (rawWindow === "5h") {
                quotas.push({
                    type: "5hour",
                    label: `${displayPrefix} 5h`,
                    shortLabel: singleGroupMode ? "5h" : `${shortPrefix} 5h`,
                    used,
                    limit: 100,
                    windowSeconds: FIVE_HOUR_SECONDS,
                    ...(resetAt ? { resetAt } : {}),
                })
            } else if (rawWindow === "weekly") {
                quotas.push({
                    type: "weekly",
                    label: `${displayPrefix} Weekly`,
                    shortLabel: singleGroupMode ? "week" : `${shortPrefix} week`,
                    used,
                    limit: 100,
                    windowSeconds: SEVEN_DAY_SECONDS,
                    ...(resetAt ? { resetAt } : {}),
                })
            } else {
                const fallbackId = typeof bucket.id === "string" && bucket.id.trim() ? bucket.id.trim() : "quota"
                const fallbackName =
                    typeof bucket.name === "string" && bucket.name.trim() ? bucket.name.trim() : rawWindow || fallbackId
                quotas.push({
                    type: rawWindow || fallbackId,
                    label: `${displayPrefix} ${fallbackName}`,
                    ...(rawWindow ? { shortLabel: singleGroupMode ? rawWindow : `${shortPrefix} ${rawWindow}` } : {}),
                    used,
                    limit: 100,
                    ...(resetAt ? { resetAt } : {}),
                })
            }
        }
    }

    if (quotas.length === 0) {
        return undefined
    }

    const limitReached = quotas.some((quota) => quota.used >= quota.limit)
    return {
        currency: "",
        isAvailable: true,
        allowed: !limitReached,
        limitReached,
        quotas,
        retrievedAt: new Date().toISOString(),
    }
}

export interface FetchAntigravityUsageOptions {
    readonly binaryPath?: string
    readonly modelId?: string
    readonly signal?: AbortSignal
    readonly timeoutMs?: number
}

/** Query local `agy usage --json` quota usage without polling a login shell. */
export async function fetchAntigravityUsage(options: FetchAntigravityUsageOptions = {}): Promise<AccountUsageData | undefined> {
    if (options.signal?.aborted) {
        throw createAbortError()
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS
    const probe = await probeAntigravityBinary(options.binaryPath, Math.min(timeoutMs, 5000))
    if (options.signal?.aborted) {
        throw createAbortError()
    }
    if (!probe.binaryPath) return undefined
    if (!probe.meetsMinVersion) {
        // A resolved executable with no version failed to start, timed out or returned invalid output.
        // Only a known unsupported version is a permanent prerequisite failure.
        if (!probe.version) throw new Error("Antigravity CLI version check failed before the usage query.")
        return undefined
    }

    const binaryPath = probe.binaryPath
    return await new Promise<AccountUsageData | undefined>((resolve, reject) => {
        let stdout = ""
        let stderr = ""
        let settled = false
        let child: ChildProcess | undefined

        const onAbort = () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            void terminateProcessTree(child)
            reject(createAbortError())
        }

        const cleanupAbortListener = () => {
            options.signal?.removeEventListener("abort", onAbort)
        }

        try {
            child = spawnAntigravityProcess(binaryPath, ["usage", "--json"], {
                cwd: os.tmpdir(),
                env: process.env,
            })
        } catch (error) {
            cleanupAbortListener()
            const detail = sanitizeAcpText(error instanceof Error ? error.message : String(error))
            reject(
                new Error(
                    detail ? `Failed to start Antigravity usage query: ${detail}` : "Failed to start Antigravity usage query.",
                ),
            )
            return
        }

        const timer = setTimeout(() => {
            if (settled) return
            settled = true
            cleanupAbortListener()
            void terminateProcessTree(child)
            reject(new Error(`Antigravity usage query timed out after ${Math.ceil(timeoutMs / 1_000)}s.`))
        }, timeoutMs)
        timer.unref?.()

        if (options.signal) {
            if (options.signal.aborted) {
                onAbort()
                return
            }
            options.signal.addEventListener("abort", onAbort, { once: true })
        }

        child.stdout?.on("data", (chunk: Buffer) => {
            if (stdout.length < 256_000) {
                stdout += chunk.toString("utf8")
            }
        })

        child.stderr?.on("data", (chunk: Buffer) => {
            if (stderr.length < 8_192) {
                stderr += chunk.toString("utf8")
            }
        })

        child.on("error", (error) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            cleanupAbortListener()
            const detail = sanitizeAcpText(error instanceof Error ? error.message : String(error))
            reject(new Error(detail ? `Antigravity usage query failed: ${detail}` : "Antigravity usage query failed."))
        })

        child.on("close", (code) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            cleanupAbortListener()
            if (code !== 0) {
                const detail = sanitizeAcpText(stderr)
                // CLI stderr is plain text, not an ACP error carrying a numeric error code.
                if (/^authentication required[.!]?$/im.test(detail)) {
                    resolve(undefined)
                    return
                }
                reject(
                    new Error(
                        detail
                            ? `Antigravity usage query failed (exit ${code ?? "unknown"}): ${detail}`
                            : `Antigravity usage query failed (exit ${code ?? "unknown"}).`,
                    ),
                )
                return
            }
            const parsed = parseAntigravityUsageOutput(stdout, options.modelId)
            if (!parsed) {
                reject(new Error("Antigravity usage output could not be parsed."))
                return
            }
            resolve(parsed)
        })
    })
}

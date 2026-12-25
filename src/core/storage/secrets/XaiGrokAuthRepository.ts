import fs from "node:fs/promises"
import path from "node:path"
import { writeJsonAtomic } from "@shared/storage/atomic-file"
import { FileLock } from "../backend/jsonl/FileLock"
import { getDlineDataDir } from "../disk"
import type { OAuthProfileCatalogEntry } from "./OpenAiCodexProfileAuthGarbageCollector"
import { getXaiGrokAuthFileName, getXaiGrokAuthPath, isXaiGrokAuthFileName } from "./XaiGrokAuthPath"

const MINIMUM_VALID_EXPIRY_MS = 1_000_000_000_000
/** Credentials are readable by their owner only. */
const CREDENTIAL_FILE_MODE = 0o600
const KNOWN_CREDENTIAL_KEYS = new Set([
    "type",
    "access_token",
    "refresh_token",
    "id_token",
    "expires",
    "clientId",
    "scopes",
    "accountId",
    "displayName",
    "email",
    "accountType",
    "teamId",
    "principalType",
    "principalId",
])

export interface XaiGrokOAuthCredentials {
    type?: string
    access_token: string
    refresh_token?: string
    id_token?: string
    expires: number
    clientId?: string
    scopes?: string
    accountId?: string
    displayName?: string
    email?: string
    accountType?: string
    teamId?: string
    principalType?: string
    principalId?: string
}

export type XaiGrokAuthReadResult =
    | { status: "missing" }
    | { status: "malformed" }
    | { status: "valid"; credential: XaiGrokOAuthCredentials }

export type XaiGrokAuthReplaceResult = "saved" | "changed" | "missing" | "malformed"
export type XaiGrokAuthDeleteIfMatchesResult = "deleted" | "changed" | "missing" | "malformed"

export interface XaiGrokAuthRepositoryOptions {
    secretsDir?: string
}

export interface XaiGrokAuthGcResult {
    deletedFileNames: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function optionalNonEmptyString(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined
}

export function parseXaiGrokOAuthCredentials(value: unknown): XaiGrokOAuthCredentials {
    if (!isRecord(value)) throw new Error("Grok Subscription OAuth credential must be a JSON object.")
    const accessToken = value.access_token
    if (typeof accessToken !== "string" || accessToken.length === 0) {
        throw new Error("Grok Subscription OAuth credential access_token must be a non-empty string.")
    }
    const expires = value.expires
    if (!Number.isSafeInteger(expires) || (expires as number) < MINIMUM_VALID_EXPIRY_MS) {
        throw new Error("Grok Subscription OAuth credential expires must be a valid millisecond timestamp.")
    }
    const refreshToken = value.refresh_token
    if (refreshToken !== undefined && (typeof refreshToken !== "string" || refreshToken.length === 0)) {
        throw new Error("Grok Subscription OAuth credential refresh_token must be a non-empty string when provided.")
    }

    return {
        access_token: accessToken,
        ...(refreshToken !== undefined ? { refresh_token: refreshToken } : {}),
        ...(optionalNonEmptyString(value.id_token) ? { id_token: value.id_token as string } : {}),
        expires: expires as number,
        ...(optionalNonEmptyString(value.type) ? { type: value.type as string } : {}),
        ...(optionalNonEmptyString(value.clientId) ? { clientId: value.clientId as string } : {}),
        ...(optionalNonEmptyString(value.scopes) ? { scopes: value.scopes as string } : {}),
        ...(optionalNonEmptyString(value.accountId) ? { accountId: value.accountId as string } : {}),
        ...(optionalNonEmptyString(value.displayName) ? { displayName: value.displayName as string } : {}),
        ...(optionalNonEmptyString(value.email) ? { email: value.email as string } : {}),
        ...(optionalNonEmptyString(value.accountType) ? { accountType: value.accountType as string } : {}),
        ...(optionalNonEmptyString(value.teamId) ? { teamId: value.teamId as string } : {}),
        ...(optionalNonEmptyString(value.principalType) ? { principalType: value.principalType as string } : {}),
        ...(optionalNonEmptyString(value.principalId) ? { principalId: value.principalId as string } : {}),
    }
}

function credentialsEqual(left: XaiGrokOAuthCredentials, right: XaiGrokOAuthCredentials): boolean {
    return (
        left.type === right.type &&
        left.access_token === right.access_token &&
        left.refresh_token === right.refresh_token &&
        left.id_token === right.id_token &&
        left.expires === right.expires &&
        left.clientId === right.clientId &&
        left.scopes === right.scopes &&
        left.accountId === right.accountId &&
        left.displayName === right.displayName &&
        left.email === right.email &&
        left.accountType === right.accountType &&
        left.teamId === right.teamId &&
        left.principalType === right.principalType &&
        left.principalId === right.principalId
    )
}

function serializeCredential(credential: XaiGrokOAuthCredentials): Record<string, unknown> {
    return {
        ...(credential.type !== undefined ? { type: credential.type } : {}),
        access_token: credential.access_token,
        ...(credential.refresh_token !== undefined ? { refresh_token: credential.refresh_token } : {}),
        ...(credential.id_token !== undefined ? { id_token: credential.id_token } : {}),
        expires: credential.expires,
        ...(credential.clientId !== undefined ? { clientId: credential.clientId } : {}),
        ...(credential.scopes !== undefined ? { scopes: credential.scopes } : {}),
        ...(credential.accountId !== undefined ? { accountId: credential.accountId } : {}),
        ...(credential.displayName !== undefined ? { displayName: credential.displayName } : {}),
        ...(credential.email !== undefined ? { email: credential.email } : {}),
        ...(credential.accountType !== undefined ? { accountType: credential.accountType } : {}),
        ...(credential.teamId !== undefined ? { teamId: credential.teamId } : {}),
        ...(credential.principalType !== undefined ? { principalType: credential.principalType } : {}),
        ...(credential.principalId !== undefined ? { principalId: credential.principalId } : {}),
    }
}

function preserveUnknownFields(value: unknown): Record<string, unknown> {
    if (!isRecord(value)) return {}
    return Object.fromEntries(Object.entries(value).filter(([key]) => !KNOWN_CREDENTIAL_KEYS.has(key)))
}

async function atomicWriteCredential(filePath: string, value: Record<string, unknown>): Promise<void> {
    await writeJsonAtomic(filePath, value, { mode: CREDENTIAL_FILE_MODE })
}

async function unlinkIfExists(filePath: string): Promise<void> {
    await fs.unlink(filePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
    })
}

/**
 * Owner of one Grok Subscription OAuth credential document per API Profile.
 *
 * Credentials are keyed by stable Profile ID and never share a document, so a
 * second Profile signing in cannot overwrite the first.
 */
export class XaiGrokAuthRepository {
    readonly secretsDir: string
    private readonly lock = new FileLock()

    constructor(options: XaiGrokAuthRepositoryOptions = {}) {
        this.secretsDir = path.resolve(options.secretsDir ?? path.join(getDlineDataDir(), "secrets"))
    }

    filePath(profileId: string): string {
        return getXaiGrokAuthPath(this.secretsDir, profileId)
    }

    async read(profileId: string): Promise<XaiGrokAuthReadResult> {
        return this.readPath(this.filePath(profileId))
    }

    async save(profileId: string, credential: XaiGrokOAuthCredentials): Promise<void> {
        const validated = parseXaiGrokOAuthCredentials(credential)
        await this.withProfileFile(profileId, async (filePath) => {
            const existing = await this.readRawObject(filePath)
            await atomicWriteCredential(filePath, { ...preserveUnknownFields(existing), ...serializeCredential(validated) })
        })
    }

    async delete(profileId: string): Promise<void> {
        await this.withProfileFile(profileId, (filePath) => unlinkIfExists(filePath))
    }

    async replaceIfMatches(
        profileId: string,
        expectedCredential: XaiGrokOAuthCredentials,
        nextCredential: XaiGrokOAuthCredentials,
    ): Promise<XaiGrokAuthReplaceResult> {
        const expected = parseXaiGrokOAuthCredentials(expectedCredential)
        const next = parseXaiGrokOAuthCredentials(nextCredential)
        return this.withProfileFile(profileId, async (filePath) => {
            const current = await this.readPath(filePath)
            if (current.status !== "valid") return current.status
            if (!credentialsEqual(current.credential, expected)) return "changed"
            const existing = await this.readRawObject(filePath)
            await atomicWriteCredential(filePath, { ...preserveUnknownFields(existing), ...serializeCredential(next) })
            return "saved"
        })
    }

    async deleteIfMatches(
        profileId: string,
        expectedCredential: XaiGrokOAuthCredentials,
    ): Promise<XaiGrokAuthDeleteIfMatchesResult> {
        const expected = parseXaiGrokOAuthCredentials(expectedCredential)
        return this.withProfileFile(profileId, async (filePath) => {
            const current = await this.readPath(filePath)
            if (current.status !== "valid") return current.status
            if (!credentialsEqual(current.credential, expected)) return "changed"
            await unlinkIfExists(filePath)
            return "deleted"
        })
    }

    /** Remove credential files whose owning `xai-grok` Profile no longer exists. */
    async collectGarbage(profiles: readonly OAuthProfileCatalogEntry[]): Promise<XaiGrokAuthGcResult> {
        const retainedFileNames = new Set(
            profiles
                .filter((profile) => profile.provider === "xai-grok" && profile.id.length > 0)
                .map((profile) => getXaiGrokAuthFileName(profile.id)),
        )
        let fileNames: string[]
        try {
            fileNames = await fs.readdir(this.secretsDir)
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return { deletedFileNames: [] }
            throw error
        }

        const deletedFileNames: string[] = []
        for (const fileName of fileNames) {
            if (!isXaiGrokAuthFileName(fileName) || retainedFileNames.has(fileName)) continue
            const filePath = path.join(this.secretsDir, fileName)
            await this.lock.withLock(filePath, () => unlinkIfExists(filePath))
            deletedFileNames.push(fileName)
        }
        return { deletedFileNames }
    }

    private async withProfileFile<T>(profileId: string, operation: (filePath: string) => Promise<T>): Promise<T> {
        const filePath = this.filePath(profileId)
        await fs.mkdir(this.secretsDir, { recursive: true })
        return this.lock.withLock(filePath, () => operation(filePath))
    }

    private async readPath(filePath: string): Promise<XaiGrokAuthReadResult> {
        let raw: string
        try {
            raw = await fs.readFile(filePath, "utf8")
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" }
            throw error
        }
        try {
            return { status: "valid", credential: parseXaiGrokOAuthCredentials(JSON.parse(raw)) }
        } catch {
            return { status: "malformed" }
        }
    }

    private async readRawObject(filePath: string): Promise<unknown> {
        try {
            return JSON.parse(await fs.readFile(filePath, "utf8"))
        } catch {
            return undefined
        }
    }
}

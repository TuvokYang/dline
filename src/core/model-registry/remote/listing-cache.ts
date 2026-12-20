/**
 * On-disk cache of vendor model listings.
 *
 * Every remote listing result is cached here, independently of the provider
 * catalog file: a preview listing must not rewrite curated metadata, yet it
 * should still survive a process restart and be shared across windows. The
 * cache identity covers the catalog key, profile, base URL and credentials, so
 * changing any of them starts a separate bucket. Credentials are only hashed
 * into the file name and are never written to disk.
 */

import { createHash } from "node:crypto"
import { getDlineCacheDir } from "@core/storage/disk"
import type { ModelInfo } from "@shared/providers/types"
import { writeJsonAtomic } from "@shared/storage/atomic-file"
import fs from "fs/promises"
import * as path from "path"

const LISTING_CACHE_DIR = "model-listings"
const LISTING_CACHE_VERSION = 1

export interface ListingCacheIdentity {
    readonly catalogKey: string
    readonly profileId?: string
    readonly baseUrl?: string
    readonly apiKey?: string
    readonly vendorCredentials?: Readonly<Record<string, string>>
    readonly imageModelsOnly?: boolean
}

export interface CachedListing {
    readonly fetchedAt: number
    readonly models: Record<string, ModelInfo>
}

interface StoredListing extends CachedListing {
    version: number
    catalogKey: string
}

/** Stable file-name digest; credentials contribute to the hash but are never stored. */
export function listingCacheKey(identity: ListingCacheIdentity): string {
    const material = JSON.stringify([
        LISTING_CACHE_VERSION,
        identity.catalogKey,
        identity.profileId ?? "",
        identity.baseUrl ?? "",
        identity.apiKey ?? "",
        identity.vendorCredentials ?? {},
        ...(identity.imageModelsOnly ? ["images"] : []),
    ])
    return createHash("sha256").update(material).digest("hex")
}

function listingCacheFile(key: string): string {
    return path.join(getDlineCacheDir(), LISTING_CACHE_DIR, `${key}.json`)
}

function isModelRecord(value: unknown): value is Record<string, ModelInfo> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Read a cached listing; a missing or unreadable file reads as no cache. */
export async function readCachedListing(key: string): Promise<CachedListing | undefined> {
    try {
        const raw = await fs.readFile(listingCacheFile(key), "utf8")
        const parsed = JSON.parse(raw) as Partial<StoredListing>
        if (parsed.version !== LISTING_CACHE_VERSION) return undefined
        if (typeof parsed.fetchedAt !== "number" || !Number.isFinite(parsed.fetchedAt)) return undefined
        if (!isModelRecord(parsed.models)) return undefined
        return { fetchedAt: parsed.fetchedAt, models: parsed.models }
    } catch {
        return undefined
    }
}

/** Write a listing atomically; a cache failure never fails discovery. */
export async function writeCachedListing(key: string, catalogKey: string, listing: CachedListing): Promise<void> {
    const stored: StoredListing = {
        version: LISTING_CACHE_VERSION,
        catalogKey,
        fetchedAt: listing.fetchedAt,
        models: listing.models,
    }
    await writeJsonAtomic(listingCacheFile(key), stored)
}

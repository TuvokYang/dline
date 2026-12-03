import path from "node:path"
import { hashPromptContent } from "@core/prompts/system-prompt-cache/hash"
import { readDirectory } from "@utils/fs"
import fs from "fs/promises"
import { parseYamlFrontmatter } from "./frontmatter"

/**
 * One rule file's parsed bytes.
 *
 * The snapshot is the cache's unit of sharing: the raw text, its content hash and
 * the parsed YAML frontmatter all come from the same read, so a caller that changes
 * nothing pays no filesystem work on the next request. Conditional evaluation stays
 * outside the snapshot because it depends on the request's dynamic context
 * (`RuleEvaluationContext`), not on the file.
 */
export interface RuleFileSnapshot {
    readonly absolutePath: string
    /** `hashPromptContent` over the trimmed bytes that were parsed. */
    readonly contentHash: string
    /** Trimmed file text, exactly as the rule loaders previously read it. */
    readonly raw: string
    readonly frontmatter: Readonly<Record<string, unknown>>
    readonly body: string
    readonly hadFrontmatter: boolean
    readonly parseError?: string
}

export interface RuleSourceCacheMetrics {
    readonly files: number
    /** Filesystem reads performed since construction. */
    readonly reads: number
    /** Requests answered from a published snapshot or a shared in-flight read. */
    readonly hits: number
    readonly listings: number
    /** Directory enumerations performed since construction. */
    readonly listingReads: number
    /** Requests answered from a published listing or a shared in-flight enumeration. */
    readonly listingHits: number
}

/**
 * One rule directory's files, as a single recursive enumeration reported them.
 *
 * Absolute paths, filtered by extension exactly like the scan helpers, so a caller can
 * hand the list straight to the content loader. Membership is the only fact cached here;
 * each file's bytes stay in their own snapshot.
 */
export interface RuleDirectoryListing {
    readonly files: readonly string[]
}

/** What a caller wants enumerated; the shape the rule scans already use. */
export interface RuleDirectoryListingRequest {
    readonly directoryPath: string
    /** Empty string means "every extension", matching `readDirectoryRecursive`. */
    readonly allowedFileExtension?: string
    readonly excludedPaths?: string[][]
}

interface ListingEntry {
    readonly key: string
    /** The directory this listing describes; membership changes drop it. */
    readonly directory: string
    listing?: RuleDirectoryListing
    inFlight?: Promise<RuleDirectoryListing>
    generation: number
}

/**
 * Identity of one enumeration request.
 *
 * The extension and exclusions change which files qualify, so they belong in the key:
 * `.cursor/rules` is enumerated as `.mdc` only while `.agents/rules` takes everything.
 */
function listingKey(directoryPath: string, allowedFileExtension: string, excludedPaths: readonly string[][]): string {
    const excluded = excludedPaths.map((parts) => parts.join("/")).join("\u0001")
    return `${directoryPath}\u0000${allowedFileExtension}\u0000${excluded}`
}

export interface RuleSourceCacheDeps {
    /** Bytes source. Defaults to `fs.readFile`; tests inject a counting reader. */
    readonly readFile?: (absolutePath: string) => Promise<string>
    /** Upper bound on cached files so a long-lived host cannot grow without limit. */
    readonly maxEntries?: number
}

const DEFAULT_MAX_ENTRIES = 2048
/** A read overlapping repeated invalidations is retried this many times, then left uncached. */
const MAX_READ_ATTEMPTS = 3

interface CacheEntry {
    snapshot?: RuleFileSnapshot
    inFlight?: Promise<RuleFileSnapshot>
    /** Bumped by every invalidation so a read that started earlier cannot publish. */
    generation: number
}

function isWithin(parent: string, candidate: string): boolean {
    const relative = path.relative(parent, candidate)
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

/**
 * Memory-only rule content cache shared by every task in the process.
 *
 * The cache owns file bytes and directory membership, nothing else. Correctness rests
 * on push invalidation: the prompt-input watcher reports a `change` per path (and a
 * directory event for create/delete/rename), so an invalidation is the only way a
 * cached fact stops being current. A read failure is never stored, so stale or
 * half-read bytes cannot be handed out as a fresh snapshot, and a read invalidated
 * while in flight never publishes.
 */
export class RuleSourceCache {
    private readonly readFile: (absolutePath: string) => Promise<string>
    private readonly maxEntries: number
    private readonly entries = new Map<string, CacheEntry>()
    private readonly listings = new Map<string, ListingEntry>()
    private reads = 0
    private hits = 0
    private listingReads = 0
    private listingHits = 0

    constructor(deps: RuleSourceCacheDeps = {}) {
        this.readFile = deps.readFile ?? ((absolutePath) => fs.readFile(absolutePath, "utf8"))
        this.maxEntries = Math.max(1, deps.maxEntries ?? DEFAULT_MAX_ENTRIES)
    }

    /**
     * Read one rule file, reusing the cached snapshot while it is believed current.
     *
     * Concurrent callers share one filesystem read. A read error propagates instead of
     * returning previously cached bytes, so the caller's existing failure handling
     * reports the real problem rather than an unverifiable "fresh" candidate.
     */
    async readRuleFile(absolutePath: string): Promise<RuleFileSnapshot> {
        const resolved = path.resolve(absolutePath)
        const existing = this.entries.get(resolved)
        if (existing?.snapshot) {
            this.hits += 1
            return existing.snapshot
        }
        if (existing?.inFlight) {
            this.hits += 1
            return existing.inFlight
        }
        const entry: CacheEntry = existing ?? { generation: 0 }
        if (!existing) this.entries.set(resolved, entry)
        const read = this.loadEntry(resolved, entry)
        entry.inFlight = read
        try {
            return await read
        } catch (error) {
            // A failed read is not a snapshot: drop the placeholder so the next request
            // reads again instead of finding an entry it cannot use.
            if (!entry.snapshot && this.entries.get(resolved) === entry) this.entries.delete(resolved)
            throw error
        } finally {
            if (entry.inFlight === read) entry.inFlight = undefined
        }
    }

    /**
     * Drop one file's snapshot and every listing that could now be wrong.
     *
     * Add/unlink/change all funnel through here. A path that was never cached still
     * invalidates the listing that would have named it, because a created or deleted
     * file changes membership without ever having a snapshot of its own.
     */
    invalidatePath(absolutePath: string): boolean {
        const resolved = path.resolve(absolutePath)
        const listingsDropped = this.invalidateListings((directory) => isWithin(directory, resolved))
        const entry = this.entries.get(resolved)
        if (!entry) return listingsDropped > 0
        entry.generation += 1
        entry.snapshot = undefined
        this.entries.delete(resolved)
        return true
    }

    /**
     * Drop everything one watcher report could have changed, given only its path.
     *
     * A watcher reports `add`, `change` and `unlink`, and a created or removed directory
     * arrives through the `add` channel carrying the directory's own path. Without a
     * `stat` the cache cannot tell the two apart, so it drops the path itself and
     * anything cached beneath it. A rename arrives as `unlink` plus `add`, and each half
     * is covered by the same rule.
     */
    invalidateChange(absolutePath: string): void {
        this.invalidatePath(absolutePath)
        this.invalidateDirectory(absolutePath)
    }

    /**
     * Drop every cached file inside (or below) a directory.
     *
     * A rename and a created directory cannot name each affected file, so the owning
     * directory is the narrowest statement the watcher can make.
     */
    invalidateDirectory(directoryPath: string): number {
        const root = path.resolve(directoryPath)
        let dropped = 0
        for (const [key, entry] of [...this.entries]) {
            if (!isWithin(root, key)) continue
            entry.generation += 1
            entry.snapshot = undefined
            this.entries.delete(key)
            dropped += 1
        }
        // A recursive listing of an ancestor changed too: it either gained or lost the
        // subtree the watcher just reported.
        this.invalidateListings((directory) => isWithin(root, directory) || isWithin(directory, root))
        return dropped
    }

    /** Drop everything. Host shutdown and test isolation use this. */
    disposeAll(): void {
        for (const entry of this.entries.values()) {
            entry.generation += 1
            entry.snapshot = undefined
        }
        this.entries.clear()
        for (const entry of this.listings.values()) {
            entry.generation += 1
            entry.listing = undefined
        }
        this.listings.clear()
        // The counters describe the state that was just released, so they go with it.
        // Left behind, a later reading would describe two lifetimes at once.
        this.reads = 0
        this.hits = 0
        this.listingReads = 0
        this.listingHits = 0
    }

    getMetrics(): RuleSourceCacheMetrics {
        return {
            files: this.entries.size,
            reads: this.reads,
            hits: this.hits,
            listings: this.listings.size,
            listingReads: this.listingReads,
            listingHits: this.listingHits,
        }
    }

    /**
     * Enumerate one rule directory, reusing the last scan while it is believed current.
     *
     * Rule discovery runs on every request (`scanRuleToggles` for the panel, the loaders
     * for the prompt) even when no file changed. The watcher already says when the
     * directory gained, lost or renamed a file, so between those events the previous
     * enumeration is the current one.
     *
     * A failed enumeration propagates exactly like `readDirectory`: the caller's existing
     * failure path reports it, and no entries are invented for a directory that could not
     * be read.
     */
    async readDirectoryListing(request: RuleDirectoryListingRequest): Promise<RuleDirectoryListing> {
        const directory = path.resolve(request.directoryPath)
        const extension = request.allowedFileExtension ?? ""
        const excludedPaths = request.excludedPaths ?? []
        const key = listingKey(directory, extension, excludedPaths)
        const existing = this.listings.get(key)
        if (existing?.listing) {
            this.listingHits += 1
            return existing.listing
        }
        if (existing?.inFlight) {
            this.listingHits += 1
            return existing.inFlight
        }
        const entry: ListingEntry = existing ?? { key, directory, generation: 0 }
        if (!existing) this.listings.set(key, entry)
        const read = this.loadListing(entry, extension, excludedPaths)
        entry.inFlight = read
        try {
            return await read
        } catch (error) {
            if (!entry.listing && this.listings.get(key) === entry) this.listings.delete(key)
            throw error
        } finally {
            if (entry.inFlight === read) entry.inFlight = undefined
        }
    }

    private async loadEntry(resolved: string, entry: CacheEntry): Promise<RuleFileSnapshot> {
        let snapshot: RuleFileSnapshot | undefined
        for (let attempt = 0; attempt < MAX_READ_ATTEMPTS; attempt += 1) {
            const generation = entry.generation
            this.reads += 1
            const raw = (await this.readFile(resolved)).trim()
            const parsed = parseYamlFrontmatter(raw)
            snapshot = Object.freeze({
                absolutePath: resolved,
                contentHash: hashPromptContent(raw),
                raw,
                frontmatter: Object.freeze({ ...parsed.data }),
                body: parsed.body,
                hadFrontmatter: parsed.hadFrontmatter,
                ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
            })
            // An invalidation that landed while this read was running means the bytes
            // may already be superseded; retry instead of publishing a stale candidate.
            if (entry.generation === generation) {
                entry.snapshot = snapshot
                this.entries.set(resolved, entry)
                this.evictOverflow(resolved)
                return snapshot
            }
        }
        // Repeatedly invalidated under contention: answer with the last read but do not
        // cache it, so no caller mistakes it for a current snapshot later.
        if (!snapshot) throw new Error(`Rule source cache failed to read ${resolved}`)
        return snapshot
    }

    /** Drop every listing the caller's predicate rejects; returns how many went. */
    private invalidateListings(predicate: (directory: string) => boolean): number {
        let dropped = 0
        for (const [key, entry] of [...this.listings]) {
            if (!predicate(entry.directory)) continue
            entry.generation += 1
            entry.listing = undefined
            this.listings.delete(key)
            dropped += 1
        }
        return dropped
    }

    private async loadListing(
        entry: ListingEntry,
        extension: string,
        excludedPaths: readonly string[][],
    ): Promise<RuleDirectoryListing> {
        let listing: RuleDirectoryListing | undefined
        for (let attempt = 0; attempt < MAX_READ_ATTEMPTS; attempt += 1) {
            const generation = entry.generation
            this.listingReads += 1
            const entries = await readDirectory(entry.directory, excludedPaths as string[][])
            // Same filter the scan helpers apply, kept here so callers inherit one grammar.
            const files = extension === "" ? entries : entries.filter((file) => path.extname(file) === extension)
            listing = Object.freeze({ files: Object.freeze(files) })
            if (entry.generation === generation) {
                entry.listing = listing
                this.listings.set(entry.key, entry)
                return listing
            }
        }
        // Repeatedly invalidated under contention: answer without caching, as with files.
        if (!listing) throw new Error(`Rule source cache failed to enumerate ${entry.directory}`)
        return listing
    }

    private evictOverflow(keep: string): void {
        while (this.entries.size > this.maxEntries) {
            const oldest = this.entries.keys().next()
            if (oldest.done || oldest.value === keep) return
            this.entries.delete(oldest.value)
        }
    }
}

let sharedCache: RuleSourceCache | undefined

/** Process-wide rule content cache. Tests construct their own instance. */
export function getRuleSourceCache(): RuleSourceCache {
    sharedCache ??= new RuleSourceCache()
    return sharedCache
}

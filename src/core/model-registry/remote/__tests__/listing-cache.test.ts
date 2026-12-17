import { readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { mockFetchForTesting } from "@shared/net"
import { MODEL_LIST_TTL_MS } from "@shared/providers/model-list-ttl"
import { describe, expect, it, vi } from "vitest"
import { listingCacheKey, readCachedListing, writeCachedListing } from "../listing-cache"
import { discoverProviderModels } from "../model-refresh"

async function withHomeDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
    const dir = path.join(tmpdir(), `dline-listing-cache-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    const previous = process.env.DLINE_HOME_DIR
    process.env.DLINE_HOME_DIR = dir
    try {
        return await run(dir)
    } finally {
        if (previous === undefined) delete process.env.DLINE_HOME_DIR
        else process.env.DLINE_HOME_DIR = previous
        await rm(dir, { recursive: true, force: true })
    }
}

function listing(ids: string[]) {
    return new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), {
        headers: { "content-type": "application/json" },
    })
}

describe("listing cache", () => {
    it("round-trips a listing and never stores the credential", async () => {
        await withHomeDir(async (home) => {
            const key = listingCacheKey({ catalogKey: "openai", apiKey: "secret-key" })
            const models = { "gpt-test": { id: "gpt-test", name: "GPT Test" } }
            await writeCachedListing(key, "openai", { fetchedAt: 123, models })

            expect(await readCachedListing(key)).toEqual({ fetchedAt: 123, models })
            const dir = path.join(home, "cache", "model-listings")
            const [file] = await readdir(dir)
            expect(await readFile(path.join(dir, file), "utf8")).not.toContain("secret-key")
        })
    })

    it("separates buckets when the endpoint or credential changes", () => {
        const base = { catalogKey: "openai", apiKey: "key" }
        expect(listingCacheKey(base)).toBe(listingCacheKey({ ...base }))
        expect(listingCacheKey(base)).not.toBe(listingCacheKey({ ...base, apiKey: "other" }))
        expect(listingCacheKey(base)).not.toBe(listingCacheKey({ ...base, baseUrl: "https://proxy.example/v1" }))
    })

    it("reuses a cached listing instead of requesting the vendor again, and a manual refresh bypasses it", async () => {
        await withHomeDir(async () => {
            const requests: string[] = []
            const transport: typeof globalThis.fetch = async (url) => {
                requests.push(String(url))
                return listing(["listed"])
            }

            await mockFetchForTesting(transport, async () => {
                await discoverProviderModels("openai", { apiKey: "key" }, { persist: false })
                await discoverProviderModels("openai", { apiKey: "key" }, { persist: false })
            })
            expect(requests).toHaveLength(1)

            await mockFetchForTesting(transport, () =>
                discoverProviderModels("openai", { apiKey: "key" }, { persist: false, forceRefresh: true }),
            )
            expect(requests).toHaveLength(2)
        })
    })

    it("shares the public OpenCode listing per plan, rechecks expiry and retries an empty refresh", async () => {
        await withHomeDir(async () => {
            const clock = vi.spyOn(Date, "now").mockReturnValue(1_000)
            const requests: string[] = []
            const transport: typeof fetch = async (url, init) => {
                expect(new Headers(init?.headers).has("authorization")).toBe(false)
                requests.push(String(url))
                const api = { chat: { base_url: "https://opencode.ai/inference/go/openai/v1" } }
                const data = requests.length === 3 ? [] : [{ id: "deepseek-example", api }]
                return Response.json({ data })
            }
            const open = (profileId: string, plan = "opencode-go", forceRefresh = false) =>
                discoverProviderModels(plan, { profileId, apiKey: "unused" }, { forceRefresh, throwOnError: true })
            try {
                await mockFetchForTesting(transport, async () => {
                    await open("first")
                    clock.mockReturnValue(1_000 + MODEL_LIST_TTL_MS - 1)
                    await open("second")
                    expect(requests).toHaveLength(1)
                    await open("second", "opencode-console")
                    expect(requests[1]).not.toBe(requests[0])
                    clock.mockReturnValue(1_000 + MODEL_LIST_TTL_MS)
                    expect(await open("second")).toHaveProperty("deepseek-example")
                    await open("first")
                    await open("first", "opencode-go", true)
                    expect(requests.slice(2)).toEqual([requests[0], requests[0], requests[0]])
                })
            } finally {
                clock.mockRestore()
            }
        })
    })

    it("serves a fresh on-disk listing without contacting the vendor after a restart", async () => {
        await withHomeDir(async () => {
            const identity = { catalogKey: "openai", apiKey: "disk-key" }
            const models = { "from-disk": { id: "from-disk", name: "From Disk" } }
            await writeCachedListing(listingCacheKey(identity), "openai", { fetchedAt: Date.now(), models })
            let requests = 0
            const transport = (async () => {
                requests += 1
                return listing(["from-vendor"])
            }) as typeof globalThis.fetch

            const discovered = await mockFetchForTesting(transport, () =>
                discoverProviderModels("openai", { apiKey: "disk-key" }, { persist: false }),
            )
            expect(discovered).toEqual(models)
            expect(requests).toBe(0)
        })
    })

    it("keeps the failure visible for throwOnError callers and falls back to the cached listing otherwise", async () => {
        await withHomeDir(async () => {
            const identity = { catalogKey: "openai", apiKey: "failure-key" }
            const models = { cached: { id: "cached", name: "Cached" } }
            await writeCachedListing(listingCacheKey(identity), "openai", { fetchedAt: Date.now(), models })
            const transport = (async () => new Response(null, { status: 503 })) as typeof globalThis.fetch

            await mockFetchForTesting(transport, async () => {
                await expect(
                    discoverProviderModels(
                        "openai",
                        { apiKey: "failure-key" },
                        { persist: false, forceRefresh: true, throwOnError: true },
                    ),
                ).rejects.toThrow()
                const fallback = await discoverProviderModels(
                    "openai",
                    { apiKey: "failure-key" },
                    { persist: false, forceRefresh: true },
                )
                expect(fallback).toEqual(models)
            })
        })
    })
})

import { loadMarketplaceCatalog } from "@core/controller/mcp/loadMarketplaceCatalog"
import { readMcpMarketplaceCatalogFromCache } from "@core/storage/disk"
import type { McpMarketplaceItem } from "@shared/mcp"
import axios from "axios"
import { afterEach, describe, expect, it, vi } from "vitest"

const baseUrl = "https://marketplace.example.invalid"
const filesystem = {
    mcpId: "github.com/test/filesystem",
    name: "Filesystem",
    author: "Test",
    description: "File operations",
    githubUrl: "https://github.com/test/filesystem",
    codiconIcon: "files",
    logoUrl: "",
    category: "filesystem",
    requiresApiKey: false,
    isRecommended: false,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    lastGithubSync: "2024-01-01T00:00:00Z",
} satisfies Omit<McpMarketplaceItem, "githubStars" | "downloadCount" | "tags">
const database: McpMarketplaceItem = {
    ...filesystem,
    mcpId: "github.com/test/database",
    name: "Database",
    githubUrl: "https://github.com/test/database",
    githubStars: 200,
    downloadCount: 1000,
    tags: ["db"],
}
const catalogResponse = { data: [filesystem, database] }

async function expectStoredCatalog(items: McpMarketplaceItem[]) {
    expect(await readMcpMarketplaceCatalogFromCache()).toEqual({ items })
}

const normalizedFilesystem = { ...filesystem, githubStars: 0, downloadCount: 0, tags: [] }

describe("MCP marketplace catalog refresh", () => {
    afterEach(() => vi.restoreAllMocks())

    it("loads the full catalog when policy is absent and caches normalized entries", async () => {
        const get = vi.spyOn(axios, "get").mockResolvedValue(catalogResponse)
        const catalog = await loadMarketplaceCatalog(baseUrl, () => undefined)

        expect(get).toHaveBeenCalledExactlyOnceWith(
            "https://marketplace.example.invalid/marketplace",
            expect.objectContaining({ adapter: "fetch" }),
        )

        expect(catalog).toEqual({ items: [normalizedFilesystem, database] })
        await expectStoredCatalog([normalizedFilesystem, database])
    })

    it("applies the latest allowlist before caching, without duplicating or losing matching metadata", async () => {
        let allowlist = [{ id: filesystem.mcpId }]
        vi.spyOn(axios, "get").mockImplementation(async () => {
            allowlist = [{ id: database.mcpId }, { id: "github.com/test/unknown" }, { id: database.mcpId }]
            return catalogResponse
        })
        const catalog = await loadMarketplaceCatalog(baseUrl, () => allowlist)

        expect(catalog).toEqual({ items: [database] })
        await expectStoredCatalog([database])
    })

    it.each([
        { name: "empty", allowlist: [] },
        { name: "nonmatching", allowlist: [{ id: "github.com/test/unknown" }] },
    ])("caches zero entries for an $name allowlist", async ({ allowlist }) => {
        vi.spyOn(axios, "get").mockResolvedValue(catalogResponse)
        const catalog = await loadMarketplaceCatalog(baseUrl, () => allowlist)

        expect(catalog).toEqual({ items: [] })
        await expectStoredCatalog([])
    })

    it.each([
        { name: "a network failure", result: new Error("Network unavailable"), error: /Network unavailable/ },
        { name: "an invalid payload", result: null, error: /Invalid response from MCP marketplace/ },
    ])("leaves the cached catalog in place after $name", async ({ result, error }) => {
        const get = vi.spyOn(axios, "get").mockResolvedValue(catalogResponse)
        await loadMarketplaceCatalog(baseUrl, () => [{ id: database.mcpId }])

        if (result instanceof Error) get.mockRejectedValue(result)
        else get.mockResolvedValue({ data: result })
        await expect(loadMarketplaceCatalog(baseUrl, () => [])).rejects.toThrow(error)
        await expectStoredCatalog([database])
    })
})

import { writeMcpMarketplaceCatalogToCache } from "@core/storage/disk"
import type { McpMarketplaceCatalog, McpMarketplaceItem } from "@shared/mcp"
import { getAxiosSettings } from "@shared/net"
import axios from "axios"

export async function loadMarketplaceCatalog(
    baseUrl: string,
    readAllowlist: () => readonly { id: string }[] | undefined,
): Promise<McpMarketplaceCatalog> {
    const response = await axios.get<McpMarketplaceItem[]>(`${baseUrl}/marketplace`, {
        headers: {
            "Content-Type": "application/json",
            "User-Agent": "dline-vscode-extension",
        },
        ...getAxiosSettings(),
    })
    if (!response.data) {
        throw new Error("Invalid response from MCP marketplace API")
    }

    // Read the current policy after the response arrives, before publishing any items.
    const allowlist = readAllowlist()
    const normalized = response.data.map((item) => ({
        ...item,
        githubStars: item.githubStars ?? 0,
        downloadCount: item.downloadCount ?? 0,
        tags: item.tags ?? [],
    }))
    const allowedIds = allowlist && new Set(allowlist.map(({ id }) => id))
    const items = allowedIds ? normalized.filter(({ mcpId }) => allowedIds.has(mcpId)) : normalized
    const catalog = { items }
    await writeMcpMarketplaceCatalogToCache(catalog)
    return catalog
}

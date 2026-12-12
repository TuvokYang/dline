/** HTTPS inference hosts documented for Azure OpenAI and Microsoft Foundry. */
export function parseAzureOpenAiEndpoint(value: string | undefined): URL | undefined {
    if (!value) return undefined
    try {
        const url = new URL(value)
        const host = url.hostname
        const officialHost = /^(?:[a-z0-9-]+\.)+(?:openai|services\.ai)\.azure\.(?:com|us)$/.test(host)
        return url.protocol === "https:" && officialHost && !url.username && !url.password ? url : undefined
    } catch {
        return undefined
    }
}

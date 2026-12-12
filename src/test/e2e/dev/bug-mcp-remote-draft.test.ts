import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { expect, type Frame } from "@playwright/test"

type RefreshProbe = Window & { mcpDraftRefreshes?: string[] }

async function observeRefreshes(sidebar: Frame): Promise<void> {
    await sidebar.evaluate(() => {
        const names: string[] = []
        ;(window as RefreshProbe).mcpDraftRefreshes = names
        window.addEventListener("message", (event) => {
            const response = event.data?.grpc_response
            const servers: { name: string }[] | undefined = response?.message?.mcpServers
            if (event.data?.type !== "grpc_response" || !response?.is_streaming || !Array.isArray(servers)) return

            // Observe the host's push, then let React and the Toolkit reflect it into the focused input.
            requestAnimationFrame(() => requestAnimationFrame(() => names.push(...servers.map(({ name }) => name))))
        })
    })
}

async function addDisabledServer(settingsPath: string, name: string): Promise<void> {
    const settings = JSON.parse(await readFile(settingsPath, "utf8")) as { mcpServers: Record<string, unknown> }
    settings.mcpServers[name] = { type: "streamableHttp", url: "http://127.0.0.1:1/mcp", disabled: true }
    await writeFile(settingsPath, JSON.stringify(settings), "utf8")
}

e2e("MCP list refresh preserves the focused remote server draft", async ({ helper, sidebar, dlineDocsDir, userDataDir }) => {
    await helper.signin(sidebar)
    await sidebar.getByRole("button", { name: "Show MCP Servers", exact: true }).click()
    await sidebar.getByRole("button", { name: "Go to MCP server settings", exact: true }).click()
    await sidebar.getByRole("button", { name: "Remote Servers", exact: true }).click()
    await observeRefreshes(sidebar)

    const settingsPath = path.join(dlineDocsDir, "settings", "mcp_settings.json")
    const fields = [
        { label: "Server Name", draft: "draft-remote-server", marker: "e2e-refresh-during-name" },
        { label: "Server URL", draft: "https://example.test/mcp", marker: "e2e-refresh-during-url" },
    ]

    for (const { label, draft, marker } of fields) {
        await e2e.step(`${label} keeps its draft across a host push before blur`, async () => {
            const input = sidebar.locator(`vscode-text-field[aria-label="${label}"] input`)
            await input.pressSequentially(draft)
            await expect(input).toBeFocused()
            await expect(input).toHaveValue(draft)

            await addDisabledServer(settingsPath, marker)
            await expect
                .poll(() => sidebar.evaluate(() => (window as RefreshProbe).mcpDraftRefreshes), {
                    message: `Waiting for the host's MCP subscription to deliver ${marker}`,
                    timeout: 15_000,
                })
                .toContain(marker)
            await expect(input).toBeFocused()
            await expect(input).toHaveValue(draft)
        })
    }

    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
})

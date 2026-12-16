import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { closeElectronHost } from "@e2e/utils/host-lifecycle"
import { expect } from "@playwright/test"

const serverName = "e2e-shared-mcp"

e2e("MCP workspace controls in both views", async ({ helper, openVSCode, workspaceDir }) => {
    const name = "project-echo"
    const descriptor = path.join(workspaceDir, ".agents", "mcp", `${name}.json`)
    await mkdir(path.dirname(descriptor), { recursive: true })
    const original = JSON.stringify({
        name,
        description: "Isolated workspace fixture",
        type: "stdio",
        command: process.execPath,
        args: [path.join(E2ETestHelper.E2E_TESTS_DIR, "fixtures", "workspace-mcp-server.mjs")],
    })
    await writeFile(descriptor, original)
    const app = await openVSCode(workspaceDir)
    try {
        const page = await app.firstWindow()
        await E2ETestHelper.openClineSidebar(page)
        const sidebar = await helper.getSidebar(page)
        await E2ETestHelper.dismissWhatsNewModal(sidebar)
        await helper.signin(sidebar)
        const show = sidebar.getByRole("button", { name: "Show MCP Servers", exact: true })
        const settings = sidebar.getByRole("button", { name: "Go to MCP server settings" })
        const toggle = sidebar.getByRole("switch", { name: `Enable ${name}`, exact: true })
        await show.click()
        await expect(toggle).toBeChecked()
        const status = sidebar.getByRole("img", { name: "Connected", exact: true })
        await status.hover()
        await expect(sidebar.getByRole("tooltip")).toHaveText("Connected")
        const size = await status.evaluate((node) => node.getBoundingClientRect().width)
        expect(size).toBeGreaterThan(0)
        expect(size).toBeLessThanOrEqual(8)
        await expect(sidebar.getByRole("button", { name: "Restart Server", exact: true })).toBeEnabled()
        await settings.click()
        await expect(sidebar.getByRole("heading", { name: "MCP Servers" })).toBeVisible()
        await toggle.click()
        await expect(toggle).not.toBeChecked()
        await expect(status).toBeVisible()
        await sidebar.getByRole("button", { name: "Done", exact: true }).click()
        await show.click()
        await expect(toggle).not.toBeChecked()
        await toggle.click()
        await expect(toggle).toBeChecked()
        await settings.click()
        await expect(toggle).toBeChecked()
        expect(await readFile(descriptor, "utf8")).toBe(original)
    } finally {
        await closeElectronHost(app)
    }
})

e2e("List and stop a pending MCP handshake", async ({ dlineDocsDir, helper, openVSCode, workspaceDir }) => {
    const file = path.join(dlineDocsDir, "settings", "mcp_settings.json")
    await mkdir(path.dirname(file), { recursive: true })
    const config = {
        type: "stdio",
        command: process.execPath,
        args: [path.join(E2ETestHelper.E2E_TESTS_DIR, "fixtures", "hanging-mcp-server.mjs")],
    }
    await writeFile(file, JSON.stringify({ mcpServers: { slow: config, off: { ...config, disabled: true } } }))
    const app = await openVSCode(workspaceDir)
    try {
        const page = await app.firstWindow()
        await E2ETestHelper.openClineSidebar(page)
        const sidebar = await helper.getSidebar(page)
        await E2ETestHelper.dismissWhatsNewModal(sidebar)
        await helper.signin(sidebar)
        const slow = sidebar.getByRole("switch", { name: "Enable slow", exact: true })
        const off = sidebar.getByRole("switch", { name: "Enable off", exact: true })
        const connecting = sidebar.getByRole("img", { name: "Connecting...", exact: true })
        await sidebar.getByRole("button", { name: "Show MCP Servers", exact: true }).click()
        await expect(slow).toBeChecked()
        await expect(off).toBeDisabled()
        await expect(connecting).toBeVisible()
        await sidebar.getByRole("button", { name: "Go to MCP server settings" }).click()
        await expect(sidebar.getByRole("heading", { name: "MCP Servers", exact: true })).toBeVisible()
        await expect(connecting).toBeVisible()
        await expect(off).not.toBeChecked()
        await slow.click()
        await expect.poll(async () => JSON.parse(await readFile(file, "utf8")).mcpServers.slow.disabled).toBe(true)
        await expect(connecting).toHaveCount(0)
        await expect(slow).not.toBeChecked()
        await expect(off).not.toBeChecked()
    } finally {
        await closeElectronHost(app)
    }
})

e2e("MCP workspace inclusion does not stop a shared connection", async ({ dlineDocsDir, helper, openVSCode, workspaceDir }) => {
    const settingsPath = path.join(dlineDocsDir, "settings", "mcp_settings.json")
    await mkdir(path.dirname(settingsPath), { recursive: true })
    await writeFile(
        settingsPath,
        JSON.stringify({
            mcpServers: {
                [serverName]: {
                    type: "stdio",
                    command: process.execPath,
                    args: [path.join(E2ETestHelper.E2E_TESTS_DIR, "fixtures", "workspace-mcp-server.mjs")],
                    disabled: false,
                },
            },
        }),
    )
    const readDisabled = async () => {
        const settings = JSON.parse(await readFile(settingsPath, "utf8")) as {
            mcpServers: Record<string, { disabled?: boolean }>
        }
        return settings.mcpServers[serverName].disabled
    }

    const app = await openVSCode(workspaceDir)
    try {
        const page = await app.firstWindow()
        await E2ETestHelper.openClineSidebar(page)
        const sidebar = await helper.getSidebar(page)
        await E2ETestHelper.dismissWhatsNewModal(sidebar)
        await helper.signin(sidebar)

        const toggle = sidebar.getByRole("switch", { name: `Enable ${serverName}`, exact: true })
        const show = sidebar.getByRole("button", { name: "Show MCP Servers", exact: true })
        await show.click()
        await expect(toggle).toBeEnabled()
        await expect(toggle).toBeChecked()
        await toggle.click()
        await expect(toggle).not.toBeChecked()
        expect(await readDisabled()).toBe(false)
        await expect(sidebar.getByRole("button", { name: "Restart Server", exact: true })).toHaveCount(0)

        await sidebar.getByRole("button", { name: "Go to MCP server settings", exact: true }).click()
        await expect(sidebar.getByRole("heading", { name: "MCP Servers", exact: true })).toBeVisible()
        await expect(toggle).toBeChecked()
        await sidebar.getByText(serverName, { exact: true }).click()
        await expect(sidebar.getByText("e2e_workspace_echo", { exact: true })).toBeVisible()
        await toggle.click()
        await expect(toggle).not.toBeChecked()
        await expect.poll(readDisabled).toBe(true)
        await expect(sidebar.getByText("e2e_workspace_echo", { exact: true })).toHaveCount(0)

        await sidebar.getByRole("button", { name: "Done", exact: true }).click()
        await show.click()
        await expect(toggle).not.toBeChecked()
        await expect(toggle).toBeDisabled()
        expect(await readDisabled()).toBe(true)
    } finally {
        await closeElectronHost(app)
    }
})

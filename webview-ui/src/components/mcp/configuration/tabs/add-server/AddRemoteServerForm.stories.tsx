import { McpServers } from "@shared/proto/dline/mcp"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { expect, fireEvent, spyOn, userEvent, waitFor, within } from "storybook/test"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { McpServiceClient } from "@/services/grpc-client"
import AddRemoteServerForm from "./AddRemoteServerForm"

function RemoteServerFixture() {
    const { mcpServers, setMcpServers } = useExtensionState()
    const [added, setAdded] = useState(false)
    const status = mcpServers.find((server) => server.name === "fixture-server")?.status
    return (
        <UiLanguageProvider language="en">
            <AddRemoteServerForm onServerAdded={() => setAdded(true)} />
            <button
                onClick={() =>
                    setMcpServers([
                        { name: "fixture-server", config: "{}", status: status === "connecting" ? "connected" : "connecting" },
                    ])
                }
                type="button">
                Update server list
            </button>
            <output aria-label="Fixture connection status">{status}</output>
            {added && <p>Server added</p>}
        </UiLanguageProvider>
    )
}

const meta: Meta<typeof AddRemoteServerForm> = {
    title: "MCP/AddRemoteServerForm",
    component: AddRemoteServerForm,
    decorators: [createStorybookDecorator()],
    render: () => <RemoteServerFixture />,
}

export default meta

type Story = StoryObj<typeof meta>

function getTextInput(root: HTMLElement, label: string): HTMLInputElement {
    const input = root.querySelector(`vscode-text-field[aria-label="${label}"]`)?.shadowRoot?.querySelector("input")
    if (!input) throw new Error(`Toolkit input is missing: ${label}`)
    return input
}

export const PreservesDraft: Story = {
    args: { onServerAdded: () => undefined },
    play: async ({ canvasElement, step }) => {
        const canvas = within(canvasElement)
        const name = getTextInput(canvasElement, "Server Name")
        const url = getTextInput(canvasElement, "Server URL")
        const serverName = "draft-server"
        const serverUrl = "https://example.test/mcp"
        const addServer = spyOn(McpServiceClient, "addRemoteMcpServer")
            .mockRejectedValueOnce(new Error("Fixture rejects the first request"))
            .mockResolvedValue(McpServers.create({}))

        try {
            await step("Keep both fields when a server list update arrives before blur", async () => {
                const fields = [
                    { input: name, value: serverName, status: "connecting" },
                    { input: url, value: serverUrl, status: "connected" },
                ]
                for (const { input, value, status } of fields) {
                    await userEvent.type(input, value)
                    await expect(input).toHaveValue(value)
                    // The host pushes a list without changing keyboard focus.
                    await fireEvent.click(canvas.getByRole("button", { name: "Update server list" }))
                    await expect(canvas.getByLabelText("Fixture connection status")).toHaveTextContent(status)
                    await expect(input.matches(":focus")).toBe(true)
                    const host = (input.getRootNode() as ShadowRoot).host
                    await expect(host).toHaveProperty("value", value)
                    await expect(input).toHaveValue(value)
                }
            })

            await step("Submit the current draft, retain it on failure, and clear it on success", async () => {
                const submit = canvas.getByText("Add Server", { exact: true })
                await userEvent.click(submit)
                await expect(await canvas.findByRole("alert")).toHaveTextContent("Failed to add server")
                await expect(addServer).toHaveBeenCalledWith({ serverName, serverUrl, transportType: "streamableHttp" })
                await expect(name).toHaveValue(serverName)
                await expect(url).toHaveValue(serverUrl)
                await userEvent.click(submit)
                await expect(await canvas.findByText("Server added")).toBeVisible()
                await expect(addServer).toHaveBeenLastCalledWith({ serverName, serverUrl, transportType: "streamableHttp" })
                await waitFor(() => {
                    if (name.value !== "" || url.value !== "") throw new Error("The inputs did not clear after submission")
                })
            })
        } finally {
            addServer.mockRestore()
        }
    },
}

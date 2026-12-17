import type { McpServer } from "@shared/mcp"
import { McpServers } from "@shared/proto/dline/mcp"
import { convertMcpServersToProtoMcpServers } from "@shared/proto-conversions/mcp/mcp-server-conversion"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { expect, fn, spyOn, userEvent, within } from "storybook/test"
import ChatView from "@/components/chat/ChatView"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { McpServiceClient } from "@/services/grpc-client"
import ConfigureServersView from "./ConfigureServersView"

const meta: Meta<typeof ConfigureServersView> = {
    title: "MCP/ConfigureServersView",
    component: ConfigureServersView,
    decorators: [createStorybookDecorator({ mcpServers: [] }, "max-w-none")],
}

export default meta

type Story = StoryObj<typeof ConfigureServersView>
export const Default: Story = {}

const servers: McpServer[] = [
    { name: "project-docs", config: "{}", status: "connecting", source: "workspace" },
    { name: "local-search", config: '{"env":{"INDEX":"${env:INDEX}"}}', status: "connected", source: "settings" },
    {
        name: "project-index",
        config: "{}",
        status: "disconnected",
        source: "workspace",
        disabled: true,
        connectionDisabled: false,
    },
    { name: "archive", config: "{}", status: "disconnected", source: "settings", disabled: true },
    { name: "build-logs", config: "{}", status: "disconnected", source: "settings", error: "Connection refused" },
]

const preview = createStorybookDecorator({ uiLanguage: "zh-CN", mcpServers: servers })

async function checkSummary(container: HTMLElement, name: string, role: "status" | "alert") {
    const group = within(container).getByRole("group", { name })
    const row = within(group)
    const summary = row.getByRole(role)
    const bounds = group.getBoundingClientRect()
    const label = summary.getBoundingClientRect()
    await expect(summary).toBeVisible()
    await expect(Math.abs(label.left + label.width / 2 - (bounds.left + bounds.width / 2))).toBeLessThan(1)
    const left = row.getByText(role === "alert" ? "诊断信息" : name).getBoundingClientRect()
    const right = (role === "alert" ? row.getByRole("button", { name: "重试" }) : row.getByRole("switch")).getBoundingClientRect()
    await expect(left.right).toBeLessThan(label.left)
    await expect(label.right).toBeLessThan(right.left)
    for (const neighbor of [left, right]) {
        await expect(Math.abs(neighbor.top + neighbor.height / 2 - (label.top + label.height / 2))).toBeLessThan(1)
    }
    await expect(getComputedStyle(summary).color).toBe(getComputedStyle(row.getByRole("img")).backgroundColor)
}

async function checkLayout(container: HTMLElement) {
    await checkSummary(container, "project-docs", "status")
    await checkSummary(container, "build-logs", "alert")
    const view = within(container)
    const retry = view.getByRole("button", { name: "重试" })
    const toggle = view.getByRole("switch", { name: "启用 build-logs" }).getBoundingClientRect()
    const bounds = retry.getBoundingClientRect()
    await expect(retry).toBeEnabled()
    await expect(bounds.top).toBeGreaterThan(toggle.bottom)
    await expect(bounds.left).toBeLessThanOrEqual(toggle.left)
    await expect(bounds.right).toBeGreaterThanOrEqual(toggle.right)
    return retry
}

export const Connecting: Story = {
    decorators: [preview],
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement)
        const retry = await checkLayout(canvasElement)
        const remove = canvas.getByRole("button", { name: "删除" })
        await expect(remove).toBeEnabled()
        await expect(remove.getBoundingClientRect().top).toBeCloseTo(retry.getBoundingClientRect().top)
    },
}

export const BottomBar: Story = {
    decorators: [createStorybookDecorator({ uiLanguage: "zh-CN", mcpEnabled: true, mcpServers: servers }, "max-w-none")],
    parameters: { layout: "fullscreen", options: { showPanel: false } },
    beforeEach: () => {
        const response = McpServers.create({ mcpServers: convertMcpServersToProtoMcpServers(servers), hasWorkspace: true })
        const latest = spyOn(McpServiceClient, "getLatestMcpServers").mockResolvedValue(response)
        return () => latest.mockRestore()
    },
    render: () => <ChatView hideAnnouncement={fn()} isHidden={false} showAnnouncement={false} showHistoryView={fn()} />,
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement)
        await userEvent.click(canvas.getByRole("button", { name: "显示 MCP 服务器" }))
        const page = within(canvasElement.ownerDocument.body)
        const panel = await page.findByRole("dialog", { name: "MCP 服务器" })
        const bounds = panel.getBoundingClientRect()
        const editor = canvas.getByTestId("chat-input").getBoundingClientRect()
        await expect(bounds.left).toBeCloseTo(editor.left)
        await expect(bounds.right).toBeCloseTo(editor.right)
        await expect(await checkLayout(panel)).toBeVisible()
        await expect(within(panel).queryByRole("button", { name: "删除" })).not.toBeInTheDocument()
    },
}

export const Chinese: Story = {
    render: () => (
        <UiLanguageProvider language="zh-CN">
            <ConfigureServersView />
        </UiLanguageProvider>
    ),
}

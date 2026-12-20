import type { McpServer } from "@shared/mcp"
import { Int64 } from "@shared/proto/dline/common"
import { McpMarketplaceCatalog, McpServers } from "@shared/proto/dline/mcp"
import { ApiProfilesResponse, ImageGenerationProfilesResponse } from "@shared/proto/dline/profile"
import { TaskHistoryArray } from "@shared/proto/dline/task"
import { convertMcpServersToProtoMcpServers } from "@shared/proto-conversions/mcp/mcp-server-conversion"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { expect, fn, spyOn, within } from "storybook/test"
import HistoryView from "@/components/history/HistoryView"
import McpConfigurationView from "@/components/mcp/configuration/McpConfigurationView"
import SettingsView from "@/components/settings/SettingsView"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import { FileServiceClient, McpServiceClient, TaskServiceClient } from "@/services/grpc-client"

const meta: Meta = {
    title: "Views/Pages",
    parameters: { layout: "fullscreen" },
    decorators: [createStorybookDecorator({ uiLanguage: "zh-CN" }, "max-w-none")],
    play: async ({ canvasElement }) => {
        const page = within(canvasElement).getByRole("main")
        const viewport = canvasElement.ownerDocument.documentElement
        const bounds = page.getBoundingClientRect()
        await expect(bounds.width).toBeCloseTo(Math.min(viewport.clientWidth, 768))
        await expect(bounds.left).toBeCloseTo(viewport.clientWidth - bounds.right)
        await expect(bounds.height).toBeCloseTo(viewport.clientHeight)
        await expect(page.scrollWidth).toBeLessThanOrEqual(page.clientWidth)
    },
}

export default meta

export const Settings: StoryObj = {
    beforeEach: () => {
        const profiles = spyOn(FileServiceClient, "getApiProfiles").mockResolvedValue(ApiProfilesResponse.create({}))
        const images = spyOn(FileServiceClient, "getImageGenerationProfiles").mockResolvedValue(
            ImageGenerationProfilesResponse.create({}),
        )
        return () => {
            profiles.mockRestore()
            images.mockRestore()
        }
    },
    render: () => <SettingsView onDone={fn()} targetSection="general" />,
}

const servers: McpServer[] = [
    { name: "project-docs", config: "{}", source: "workspace", status: "connecting" },
    { name: "local-search", config: "{}", source: "settings", status: "connected" },
    { name: "build-logs", config: "{}", source: "settings", status: "disconnected", error: "Connection refused" },
]

export const Mcp: StoryObj = {
    name: "MCP",
    beforeEach: () => {
        const response = McpServers.create({ mcpServers: convertMcpServersToProtoMcpServers(servers), hasWorkspace: true })
        const latest = spyOn(McpServiceClient, "getLatestMcpServers").mockResolvedValue(response)
        const catalog = spyOn(McpServiceClient, "refreshMcpMarketplace").mockResolvedValue(McpMarketplaceCatalog.create({}))
        return () => {
            latest.mockRestore()
            catalog.mockRestore()
        }
    },
    render: () => <McpConfigurationView initialTab="configure" onDone={fn()} />,
}

const tasks = Array.from({ length: 20 }, (_, index) => ({
    id: `preview-${index}`,
    ts: Date.now() - index * 3_600_000,
    task: index === 0 ? "检查 MCP 服务器连接状态" : `验证聊天布局与输入框交互 · ${index}`,
    tokensIn: 2600,
    tokensOut: 720,
    totalCost: 0.06,
    size: 24000,
}))

export const History: StoryObj = {
    decorators: [createStorybookDecorator({ taskHistory: tasks, uiLanguage: "zh-CN" }, "max-w-none")],
    beforeEach: () => {
        const history = spyOn(TaskServiceClient, "getTaskHistory").mockImplementation(async () =>
            TaskHistoryArray.create({ tasks, totalCount: tasks.length }),
        )
        const size = spyOn(TaskServiceClient, "getTotalTasksSize").mockResolvedValue(
            Int64.create({ value: tasks.reduce((sum, task) => sum + task.size, 0) }),
        )
        return () => {
            history.mockRestore()
            size.mockRestore()
        }
    },
    render: () => <HistoryView onDone={fn()} />,
}

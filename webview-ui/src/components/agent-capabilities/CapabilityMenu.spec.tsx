import { ShellEnvironmentProfile, SubagentCapabilitiesResponse, SubagentInfo } from "@shared/proto/dline/file"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { expect, it, vi } from "vitest"
import ClineRulesToggleModal from "./ClineRulesToggleModal"

const state = vi.hoisted(() => ({
    hooksEnabled: true,
    platform: "win32",
    localClineRulesToggles: { "/sample/rules/local.md": true },
    localWorkflowToggles: { "/sample/workflows/build.md": true },
    availableTerminalProfiles: [{ id: "default", name: "Default" }],
    workspaceRoots: [{ path: "/sample", name: "sample" }],
    primaryRootIndex: 0,
    mcpServers: [],
}))
const client = vi.hoisted(() => ({
    getShellEnvironmentProfile: vi.fn(),
    updateShellEnvironmentProfile: vi.fn(),
    refreshSkills: vi.fn(),
    refreshSubagents: vi.fn(),
    refreshRules: vi.fn(),
    refreshHooks: vi.fn(),
    getAvailableTools: vi.fn(),
    getSubagentCapabilities: vi.fn(),
    getApiProfiles: vi.fn(),
}))
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => state }))
vi.mock("@/components/settings/providers/useApiProfiles", () => ({
    useApiProfiles: () => ({ loaded: true, profiles: [{ name: "Local", enabled: true, usedFor: ["subagents"] }] }),
}))
vi.mock("@/components/common/PopupModalContainer", () => ({
    default: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock("@/services/grpc-client", () => ({ FileServiceClient: client }))
vi.mock("@/config/platform.config", () => ({ PLATFORM_CONFIG: { type: 0 }, PlatformType: { VSCODE: 0 } }))

it("renders all six prepared tabs and syncs closed-panel changes without requesting a scan", async () => {
    const files = {
        revision: 1,
        shellRevision: 0,
        localSkills: [{ name: "audit", path: "/sample/skills/audit/SKILL.md", enabled: true }],
        localSubagents: [SubagentInfo.create({ name: "reviewer", path: "/sample/subagents/reviewer.yml", enabled: true })],
        hooks: { globalHooks: [{ name: "TaskStart", enabled: true, absolutePath: "/sample/hooks/TaskStart" }] },
        tools: [],
        candidates: SubagentCapabilitiesResponse.create(),
    }
    const profile = (name: string) =>
        ShellEnvironmentProfile.create({
            workspacePath: "/sample",
            profile: "default",
            environment: [{ name, value: "ok" }],
            sourceContent: `version: 1\nplatforms:\n  win32:\n    profiles:\n      default:\n        environment:\n          ${name}: ok\n`,
        })
    client.getShellEnvironmentProfile.mockResolvedValueOnce(profile("FIRST")).mockResolvedValueOnce(profile("SECOND"))
    Object.assign(state, { capabilityFiles: files })
    const menu = () => <ClineRulesToggleModal editorRef={{ current: null }} />
    const { rerender } = render(menu())
    await waitFor(() => expect(client.getShellEnvironmentProfile).toHaveBeenCalledTimes(1))
    const open = screen.getByRole("button", { name: /Show Dline Rules/ })
    const tab = (name: string) => fireEvent.click(screen.getByRole("button", { name }))
    fireEvent.click(open)
    expect(screen.getByText("local.md")).toBeVisible()
    tab("Workflows")
    expect(screen.getByText("build.md")).toBeVisible()
    tab("Hooks")
    expect(screen.getByText("TaskStart")).toBeVisible()
    tab("Skills")
    expect(screen.getByText("audit")).toBeVisible()
    tab("Subagents")
    expect(screen.getByText("reviewer")).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: /configure.*reviewer/i }))
    expect(screen.getByRole("option", { name: "Local" })).toBeInTheDocument()
    expect(screen.queryByRole("alert")).toBeNull()
    tab("Environments")
    expect(screen.getByDisplayValue("FIRST")).toBeVisible()
    fireEvent.click(open)
    Object.assign(state, { capabilityFiles: { ...files, shellRevision: 1, localSkills: [] } })
    await act(async () => rerender(menu()))
    fireEvent.click(open)
    expect(screen.getByDisplayValue("SECOND")).toBeVisible()
    tab("Skills")
    expect(screen.queryByText("audit")).toBeNull()
    expect(client.getShellEnvironmentProfile).toHaveBeenCalledTimes(2)
    for (const [name, rpc] of Object.entries(client)) {
        if (name !== "getShellEnvironmentProfile") expect(rpc).not.toHaveBeenCalled()
    }
})

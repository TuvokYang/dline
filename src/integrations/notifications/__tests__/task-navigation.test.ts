import type { TaskFocusTarget } from "@shared/ExtensionMessage"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { Uri } from "vscode"
import { TaskFocusManager } from "@/hosts/vscode/TaskFocusManager"
import { setNotificationPlatformForTesting, showSystemNotification } from ".."

const host = vi.hoisted(() => {
    const history: { id: string; task: string }[] = []
    const views: Panel[] = []
    class Panel {
        panel = { viewColumn: 3, reveal: vi.fn() }
        current?: string
        controller = {
            task: undefined as { taskId: string } | undefined,
            stateManager: { getGlobalStateKey: () => history },
            getCurrentTaskId: () => this.current,
            isUiAttached: () => true,
            requestTaskFocus: vi.fn(),
            initTask: vi.fn(async (_a, _b, _c, item) => {
                this.current = item.id
            }),
        }
        constructor() {
            views.push(this)
        }
        hasController = () => true
        getPanel = () => this.panel
        createPanel = vi.fn()
        setPendingTaskId = vi.fn()
        dispose = vi.fn()
    }
    const send = vi.fn<(_file: string, _args: string[]) => Promise<void>>()
    return { Panel, views, history, send, sidebarFocus: vi.fn(), raise: vi.fn(async (_uri: Uri) => true) }
})

vi.mock("execa", () => ({ execa: host.send }))
vi.mock("@/registry", () => ({ ExtensionRegistryInfo: { views: { Sidebar: "fixture.sidebar" } } }))
vi.mock("@/core/webview/WebviewProviderRegistry", () => ({
    WebviewProviderRegistry: { getAll: () => host.views, getSidebar: () => host.views[0] },
}))
vi.mock("@/hosts/vscode/VscodeWebviewPanelProvider", () => ({ VscodeWebviewPanelProvider: host.Panel }))
vi.mock("vscode", () => ({
    window: { state: { focused: false } },
    env: {
        openExternal: host.raise,
        uriScheme: "test-editor",
        asExternalUri: async (uri: Uri) => ({
            ...uri,
            toString: () => `${uri.scheme}://${uri.authority}${uri.path}?windowId=5&source=test`,
        }),
    },
    Uri: { from: (parts: Uri) => parts },
    commands: { executeCommand: host.sidebarFocus },
}))

const extensionId = "example.extension"
const source = { taskId: "source-task", messageTs: 42001 }
let manager: TaskFocusManager

beforeEach(() => {
    host.views.length = 0
    host.history.length = 0
    vi.clearAllMocks()
    manager = new TaskFocusManager(extensionId)
    setNotificationPlatformForTesting(() => "win32")
})

afterEach(() => {
    manager.dispose()
    setNotificationPlatformForTesting(null)
})

async function clickTarget(target: TaskFocusTarget) {
    const launch = await manager.createLink(target)
    const url = new URL(launch)
    expect(url.searchParams.get("windowId")).toBe("5")
    expect(launch).not.toContain(target.taskId)
    return { scheme: url.protocol.slice(0, -1), authority: url.host, path: url.pathname }
}

it("reveals the source editor and row instead of a visible history copy or another task", async () => {
    const sidebar = new host.Panel()
    sidebar.current = source.taskId
    const other = new host.Panel()
    other.current = "other"
    const panel = new host.Panel()
    panel.current = source.taskId
    panel.controller.task = { taskId: source.taskId }
    const uri = await clickTarget(source)
    await manager.handleUri(uri)
    expect(panel.panel.reveal).toHaveBeenCalledWith(3, false)
    expect(panel.controller.requestTaskFocus).toHaveBeenCalledExactlyOnceWith(source)
    expect(other.panel.reveal).not.toHaveBeenCalled()
    expect(host.sidebarFocus).not.toHaveBeenCalled()
    expect(host.views).toHaveLength(3)
})

it.each([true, false])("selects the originating task once even when foreground activation returns %s", async (opened) => {
    const sidebar = new host.Panel()
    sidebar.current = "unrelated"
    const panel = new host.Panel()
    panel.current = source.taskId
    host.raise.mockResolvedValueOnce(opened)
    await manager.activate(source)
    const uri = host.raise.mock.calls[0][0]
    expect(uri.toString()).not.toContain(source.taskId)
    expect(new URL(uri.toString()).searchParams.get("windowId")).toBe("5")
    if (opened) await manager.handleUri(uri)
    expect(panel.panel.reveal).toHaveBeenCalledExactlyOnceWith(3, false)
    expect(panel.controller.requestTaskFocus).toHaveBeenCalledExactlyOnceWith(source)
    expect(host.sidebarFocus).not.toHaveBeenCalled()
})

it("keeps two positions independent and never routes another host's link or an unrelated URI", async () => {
    const sidebar = new host.Panel()
    sidebar.current = source.taskId
    const first = await clickTarget(source)
    const later = await clickTarget({ ...source, messageTs: 84 })
    const otherHost = new TaskFocusManager(extensionId)
    await otherHost.handleUri(first)
    expect(await manager.handleUri({ ...first, path: "/task" })).toBe(false)
    await manager.handleUri({ ...first, path: "/notification/unknown" })
    await manager.handleUri({ ...first, authority: "another.extension" })
    expect(host.sidebarFocus).not.toHaveBeenCalled()
    await manager.handleUri(later)
    await manager.handleUri(first)
    expect(host.sidebarFocus).toHaveBeenCalledWith("fixture.sidebar.focus")
    expect(sidebar.controller.requestTaskFocus.mock.calls).toEqual([[{ ...source, messageTs: 84 }], [source]])
    manager.dispose()
    await manager.handleUri(first)
    expect(host.sidebarFocus).toHaveBeenCalledTimes(2)
})

it("opens a closed task once without replacing the sidebar and ignores deleted targets", async () => {
    const sidebar = new host.Panel()
    sidebar.current = "unrelated"
    const uri = await clickTarget(source)
    await manager.handleUri(uri)
    expect(host.views).toHaveLength(1)
    host.history.push({ id: source.taskId, task: "history" })
    await Promise.all([manager.handleUri(uri), manager.handleUri(uri)])
    expect(host.views).toHaveLength(2)
    const panel = host.views[1]
    expect(panel.current).toBe(source.taskId)
    expect(panel.panel.reveal).toHaveBeenCalledOnce()
    expect(panel.controller.requestTaskFocus).toHaveBeenCalledExactlyOnceWith(source)
    expect(sidebar.current).toBe("unrelated")
})

it("does not spawn a Windows shell when no native host is bound", async () => {
    for (const target of [undefined, source]) await showSystemNotification({ target, message: "fixture" })
    expect(host.send).not.toHaveBeenCalled()
})

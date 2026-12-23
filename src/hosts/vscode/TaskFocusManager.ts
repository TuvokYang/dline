import { randomUUID } from "node:crypto"
import * as vscode from "vscode"
import type { WebviewProvider } from "@/core/webview"
import { WebviewProviderRegistry } from "@/core/webview/WebviewProviderRegistry"
import { ExtensionRegistryInfo } from "@/registry"
import type { TaskFocusTarget } from "@/shared/ExtensionMessage"
import { Logger } from "@/shared/services/Logger"

const FOCUS_PATH = "/notification/"
const WINDOW_PATH = `${FOCUS_PATH}window`
const MAX_TARGETS = 256

/** Only this extension host can resolve its own notification links. Never take a task id from an external URI. */
export class TaskFocusManager {
    private readonly targets = new Map<string, TaskFocusTarget>()
    private readonly opening = new Map<string, Promise<WebviewProvider | undefined>>()
    private generation = 0

    constructor(private readonly extensionId: string) {}

    async createLink(target: TaskFocusTarget): Promise<string> {
        const path = FOCUS_PATH + randomUUID()
        const uri = vscode.Uri.from({ scheme: vscode.env.uriScheme, authority: this.extensionId, path })
        const external = await vscode.env.asExternalUri(uri)
        if (external.scheme !== uri.scheme || external.authority !== uri.authority) {
            throw new Error("Notification link is not a desktop extension URI")
        }
        this.targets.set(path, { ...target })
        if (this.targets.size > MAX_TARGETS) this.targets.delete(this.targets.keys().next().value!)
        return external.toString()
    }

    async handleUri(uri: Pick<vscode.Uri, "scheme" | "authority" | "path">): Promise<boolean> {
        if (!uri.path.startsWith(FOCUS_PATH)) return false
        // Native receipts already selected the task in the originating host.
        if (uri.path === WINDOW_PATH) return true
        const target = this.targets.get(uri.path)
        if (!target || uri.scheme !== vscode.env.uriScheme || uri.authority !== this.extensionId) return true
        try {
            await this.focus(target)
        } catch {
            Logger.warn("[TaskFocus] Could not reveal the notification's task")
        }
        return true
    }

    /** Select the task directly. A window-only URI requests foreground activation,
     * but even a rejected protocol launch must not lose or repeat the task jump. */
    async activate(target: TaskFocusTarget): Promise<void> {
        const foreground = vscode.window.state.focused ? undefined : this.raiseWindow()
        await this.focus(target)
        await foreground
    }

    private async raiseWindow(): Promise<void> {
        try {
            const uri = vscode.Uri.from({ scheme: vscode.env.uriScheme, authority: this.extensionId, path: WINDOW_PATH })
            const external = await vscode.env.asExternalUri(uri)
            if (
                external.scheme === uri.scheme &&
                external.authority === uri.authority &&
                (await vscode.env.openExternal(external))
            ) {
                return
            }
        } catch {
            // Do not log the resolved URI or its window token.
        }
        Logger.warn("[TaskFocus] Could not request foreground activation of the notification window")
    }

    /** Only use targets resolved by this window, never a task id supplied by a Webview. */
    async focus(target: TaskFocusTarget): Promise<void> {
        const generation = ++this.generation
        const { taskId } = target
        const provider = this.findTask(taskId) ?? (await this.openHistory(taskId))
        if (generation !== this.generation) return
        if (!provider || provider.controller.getCurrentTaskId() !== taskId) {
            Logger.warn("[TaskFocus] Notification target no longer available")
            return
        }
        if (provider === WebviewProviderRegistry.getSidebar()) {
            await vscode.commands.executeCommand(`${ExtensionRegistryInfo.views.Sidebar}.focus`)
        } else {
            const { VscodeWebviewPanelProvider } = await import("./VscodeWebviewPanelProvider")
            if (generation !== this.generation || !(provider instanceof VscodeWebviewPanelProvider)) return
            const panel = provider.getPanel()
            if (!panel || provider.controller.getCurrentTaskId() !== taskId) return
            panel.reveal(panel.viewColumn, false)
        }
        if (generation === this.generation) await provider.controller.requestTaskFocus(target)
    }

    private findTask(taskId: string): WebviewProvider | undefined {
        const matches = WebviewProviderRegistry.getAll().filter(
            (view) => view.hasController() && view.controller.isUiAttached() && view.controller.getCurrentTaskId() === taskId,
        )
        return matches.find((view) => view.controller.task?.taskId === taskId) ?? matches[0]
    }

    private async openHistory(taskId: string): Promise<WebviewProvider | undefined> {
        const pending = this.opening.get(taskId)
        if (pending) return pending
        const opening = this.createHistoryPanel(taskId)
        this.opening.set(taskId, opening)
        try {
            return await opening
        } finally {
            this.opening.delete(taskId)
        }
    }

    /** Never replace another task or an idle editor's unsent draft when the original panel was closed. */
    private async createHistoryPanel(taskId: string): Promise<WebviewProvider | undefined> {
        const { VscodeWebviewPanelProvider } = await import("./VscodeWebviewPanelProvider")
        const existing = this.findTask(taskId)
        if (existing) return existing
        const sidebar = WebviewProviderRegistry.getSidebar()
        if (!sidebar?.hasController()) return undefined
        const item = sidebar.controller.stateManager.getGlobalStateKey("taskHistory").find((entry) => entry.id === taskId)
        if (!item) return undefined
        const panel = new VscodeWebviewPanelProvider(sidebar.context, { deferController: false })
        try {
            await panel.createPanel(item.task || ExtensionRegistryInfo.displayName)
            panel.setPendingTaskId(taskId)
            await panel.controller.initTask(undefined, undefined, undefined, item)
            return panel
        } catch (error) {
            await panel.dispose()
            throw error
        }
    }

    dispose(): void {
        this.generation++
        this.targets.clear()
    }
}

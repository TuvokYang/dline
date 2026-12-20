import { WindowNotices } from "@integrations/notifications/WindowNotices"
import { resolveUiLanguage } from "@shared/UiLanguage"
import * as vscode from "vscode"
import { WebviewProviderRegistry } from "@/core/webview/WebviewProviderRegistry"
import { ExtensionRegistryInfo } from "@/registry"
import type { TaskFocusManager } from "./TaskFocusManager"

export function createTaskNotices(context: vscode.ExtensionContext, focus: TaskFocusManager): WindowNotices {
    const remote = context.extension.extensionKind === vscode.ExtensionKind.Workspace
    return new WindowNotices({
        remote: remote ? vscode.env.remoteName || "Remote" : undefined,
        desktop: vscode.env.uiKind === vscode.UIKind.Desktop,
        focused: () => vscode.window.state.focused,
        language() {
            const sidebar = WebviewProviderRegistry.getSidebar()
            const preference = sidebar?.hasController() ? sidebar.controller.stateManager.getUiLanguagePreference() : "auto"
            return resolveUiLanguage(preference, vscode.env.language)
        },
        recipient(accept, visibleOnly) {
            const providers = WebviewProviderRegistry.getAll().filter(
                (view) => view.hasController() && view.controller.isUiAttached() && accept(view.controller),
            )
            return (providers.find((view) => view.isVisible()) ?? (visibleOnly ? undefined : providers[0]))?.controller
        },
        async reveal() {
            await vscode.commands.executeCommand(`${ExtensionRegistryInfo.views.Sidebar}.focus`)
            const sidebar = WebviewProviderRegistry.getSidebar()
            return sidebar?.startupReady
        },
        focus: (target) => focus.focus(target),
        prompt: async (body, action) => (await vscode.window.showInformationMessage(body, action)) === action,
    })
}

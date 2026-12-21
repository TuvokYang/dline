import { showSystemNotification } from "@integrations/notifications"
import { WindowNotices } from "@integrations/notifications/WindowNotices"
import { resolveUiLanguage } from "@shared/UiLanguage"
import * as vscode from "vscode"
import { WebviewProviderRegistry } from "@/core/webview/WebviewProviderRegistry"
import type { TaskFocusManager } from "./TaskFocusManager"
import { WindowsReviews, windowsSender } from "./WindowsReviews"

export function createTaskNotices(context: vscode.ExtensionContext, focus: TaskFocusManager): WindowNotices {
    const remote = Boolean(vscode.env.remoteName && context.extension.extensionKind === vscode.ExtensionKind.Workspace)
    const desktop = vscode.env.uiKind === vscode.UIKind.Desktop
    const language = () => {
        const sidebar = WebviewProviderRegistry.getSidebar()
        const preference = sidebar?.hasController() ? sidebar.controller.stateManager.getUiLanguagePreference() : "auto"
        return resolveUiLanguage(preference, vscode.env.language)
    }
    const native = desktop && !remote && process.platform === "win32"
    return new WindowNotices({
        remote: remote ? vscode.env.remoteName : undefined,
        reviews: native
            ? new WindowsReviews(language, windowsSender(context.asAbsolutePath("assets/notifications/desktop.ps1")))
            : undefined,
        reviewUnavailable: native ? (target, message) => showSystemNotification({ target, message }) : undefined,
        desktop,
        focused: () => vscode.window.state.focused,
        language,
        recipient(accept, visibleOnly) {
            const providers = WebviewProviderRegistry.getAll().filter(
                (view) => view.hasController() && view.controller.isUiAttached() && accept(view.controller),
            )
            return (providers.find((view) => view.isVisible()) ?? (visibleOnly ? undefined : providers[0]))?.controller
        },
        focus: (target) => focus.focus(target),
        prompt: async (body, action) => (await vscode.window.showInformationMessage(body, action)) === action,
    })
}

import { BridgeDelivery, windowPrompt } from "@integrations/notifications/DesktopDelivery"
import { WindowNotices } from "@integrations/notifications/WindowNotices"
import { resolveUiLanguage } from "@shared/UiLanguage"
import type { ExtensionContext } from "vscode"
import { WebviewProviderRegistry } from "@/core/webview/WebviewProviderRegistry"
import { HostProvider } from "@/hosts/host-provider"
import { bindNoticeHost } from "./hostbridge/window/getNoticeEnvironment"
import type { TaskFocusManager } from "./TaskFocusManager"

function noticeLanguage(locale: string) {
    const sidebar = WebviewProviderRegistry.getSidebar()
    const preference = sidebar?.hasController() ? sidebar.controller.stateManager.getUiLanguagePreference() : "auto"
    return resolveUiLanguage(preference, locale)
}

export async function createTaskNotices(context: ExtensionContext, focus: TaskFocusManager): Promise<WindowNotices> {
    bindNoticeHost(context, focus, noticeLanguage)
    const client = HostProvider.window
    const environment = await client.getNoticeEnvironment({})
    return new WindowNotices({
        remote: environment.remote,
        native: environment.native ? new BridgeDelivery(client) : undefined,
        desktop: environment.desktop,
        focused: async () => (await client.getNoticeEnvironment({})).focused,
        language: () => noticeLanguage(environment.language),
        recipient(accept, visibleOnly) {
            const providers = WebviewProviderRegistry.getAll().filter(
                (view) => view.hasController() && view.controller.isUiAttached() && accept(view.controller),
            )
            return (providers.find((view) => view.isVisible()) ?? (visibleOnly ? undefined : providers[0]))?.controller
        },
        async focus(target) {
            await client.focusNotice(target)
        },
        prompt: windowPrompt(client),
    })
}

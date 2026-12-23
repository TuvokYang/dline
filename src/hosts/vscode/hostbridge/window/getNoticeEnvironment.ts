import type { Empty } from "@shared/proto/dline/common"
import type { NoticeEnvironment } from "@shared/proto/dline/host"
import * as vscode from "vscode"
import { NoticeWorker, notificationBinary } from "../../NoticeWorker"
import type { TaskFocusManager } from "../../TaskFocusManager"
import { registerNoticeFocus } from "./focusNotice"
import { registerDesktopNotices } from "./showDesktopNotice"

let environment: Omit<NoticeEnvironment, "focused"> | undefined

/** Only extension activation knows the installation root and the actual host kind. */
export function bindNoticeHost(context: vscode.ExtensionContext, focus: TaskFocusManager, language: (locale: string) => string) {
    const remote = context.extension.extensionKind === vscode.ExtensionKind.Workspace ? vscode.env.remoteName : undefined
    const desktop = vscode.env.uiKind === vscode.UIKind.Desktop
    const binary = desktop && !remote && notificationBinary(process.platform, process.arch)
    const state = { desktop, remote, native: Boolean(binary), language: vscode.env.language }
    const binding = registerNoticeFocus((target) => (binary ? focus.activate(target) : focus.focus(target)))
    environment = state
    context.subscriptions.push(binding, {
        dispose() {
            if (environment === state) environment = undefined
        },
    })
    if (binary) {
        const worker = NoticeWorker.forModule(
            context.asAbsolutePath("src/native/notifier/worker.cjs"),
            context.asAbsolutePath(binary),
            context.asAbsolutePath("assets/icons/icon.png"),
        )
        context.subscriptions.push(registerDesktopNotices(worker, () => language(state.language), process.platform))
    }
}

export async function getNoticeEnvironment(_request: Empty): Promise<NoticeEnvironment> {
    if (!environment) throw new Error("Notification host is not bound")
    return { ...environment, focused: vscode.window.state.focused }
}

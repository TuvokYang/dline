import { randomUUID } from "node:crypto"
import type { TaskFocusTarget } from "@shared/ExtensionMessage"
import { TaskNotice_Mode as Mode, TaskNotice } from "@shared/proto/dline/ui"
import { execa } from "execa"
import { platform } from "os"
import { HostProvider } from "@/hosts/host-provider"
import { Logger } from "@/shared/services/Logger"

interface NotificationOptions {
    kind?: "followup" | "completion"
    target?: TaskFocusTarget
    title?: string
    subtitle?: string
    message: string
}

export interface ApprovalNotificationOptions {
    message: string
    requiresExplicitApproval?: boolean
}

const NOTIFICATION_APP_ID = "Dline"
const EXPLICIT_APPROVAL_NOTIFICATION_SUFFIX = " (explicit approval required)"
const MAX_APPROVAL_NOTIFICATION_LENGTH = 140

type ExecaFn = typeof execa
let execaImpl: ExecaFn = execa
let platformImpl: typeof platform = platform

export function setNotificationExecaForTesting(mock: ExecaFn | null): void {
    execaImpl = mock ?? execa
}

export function setNotificationPlatformForTesting(mock: typeof platform | null): void {
    platformImpl = mock ?? platform
}

function escapeAppleScriptString(value: string): string {
    return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
}

function abbreviateNotificationMessage(message: string, maxLength: number): string {
    const normalizedMessage = message.replace(/\s+/g, " ").trim()
    if (normalizedMessage.length <= maxLength) {
        return normalizedMessage
    }

    return `${normalizedMessage.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`
}

export function createApprovalNotificationMessage(options: ApprovalNotificationOptions): string {
    const suffix = options.requiresExplicitApproval ? EXPLICIT_APPROVAL_NOTIFICATION_SUFFIX : ""
    const availableMessageLength = Math.max(0, MAX_APPROVAL_NOTIFICATION_LENGTH - suffix.length)
    const abbreviatedMessage = abbreviateNotificationMessage(options.message, availableMessageLength)

    return `${abbreviatedMessage}${suffix}`
}

async function showMacOSNotification(options: NotificationOptions): Promise<void> {
    const { title, subtitle = "", message } = options

    const script = `display notification "${escapeAppleScriptString(message)}" with title "${escapeAppleScriptString(title || "")}" subtitle "${escapeAppleScriptString(subtitle)}" sound name "Tink"`

    try {
        await execaImpl("osascript", ["-e", script])
    } catch (error) {
        throw new Error(`Failed to show macOS notification: ${error}`)
    }
}

async function showLinuxNotification(options: NotificationOptions): Promise<void> {
    const { title = "", subtitle = "", message } = options

    // Combine subtitle and message if subtitle exists
    const fullMessage = subtitle ? `${subtitle}\n${message}` : message

    try {
        await execaImpl("notify-send", [title, fullMessage])
    } catch (error) {
        throw new Error(`Failed to show Linux notification: ${error}`)
    }
}

export async function showSystemNotification(options: NotificationOptions): Promise<void> {
    try {
        const { title = NOTIFICATION_APP_ID, message } = options

        if (!message) {
            throw new Error("Message is required")
        }

        const notices = HostProvider.isInitialized() ? HostProvider.get().taskNotices : undefined
        // Interactive questions are announced from the durable dialog, not the handler's preview.
        if (notices && options.kind === "followup") return
        if (notices?.host.native) {
            const heading = options.subtitle || title
            if (options.target) notices.publish(options.target, message, heading)
            else {
                // An untargeted alert cannot open a task or submit an interaction.
                const alert = TaskNotice.create({ id: randomUUID(), mode: Mode.DESKTOP, title: heading, body: message })
                void notices.host.native
                    .show(
                        alert,
                        async () => ({ accepted: false, result: "no_target" }),
                        () => {},
                    )
                    .catch(() => Logger.warn("[Notifications] Desktop alert unavailable"))
            }
            return
        }
        if (notices?.host.remote) {
            const zh = notices.host.language() === "zh-CN"
            if (options.target) {
                notices.publish(options.target, zh ? "Dline：任务已完成" : "Dline: Task completed", zh ? "查看任务" : "View task")
            } else {
                await notices.host.prompt(zh ? "Dline：等待授权" : "Dline: Approval required", zh ? "确定" : "OK")
            }
            return
        }

        const normalizedOptions = {
            ...options,
            title,
            subtitle: options.subtitle || "",
        }

        switch (platformImpl()) {
            case "darwin":
                await showMacOSNotification(normalizedOptions)
                break
            case "win32":
                Logger.warn("[Notifications] Windows desktop host unavailable")
                break
            case "linux":
                await showLinuxNotification(normalizedOptions)
                break
            default:
                throw new Error("Unsupported platform")
        }
    } catch (error) {
        Logger.error("Could not show system notification", error)
    }
}

export async function showApprovalNotification(
    options: ApprovalNotificationOptions,
    notificationsEnabled: boolean,
): Promise<void> {
    if (!notificationsEnabled) {
        return
    }

    await showSystemNotification({
        subtitle: "Approval Required",
        message: createApprovalNotificationMessage(options),
    })
}

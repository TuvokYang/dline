import type { TaskFocusTarget } from "@shared/ExtensionMessage"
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

export function escapePowerShellSingleQuotedString(value: string): string {
    return value.replace(/'/g, "''")
}

export function encodePowerShellCommand(command: string): string {
    return Buffer.from(command, "utf16le").toString("base64")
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

/**
 * Note: `title` is not rendered on Windows because the ToastText02 template only exposes
 * two text slots, which we use for subtitle (id=1) and message (id=2).
 */
export function buildWindowsToastNotificationScript(options: NotificationOptions, launchUri?: string): string {
    const { subtitle = "", message } = options
    const safeSubtitle = escapePowerShellSingleQuotedString(subtitle)
    const safeMessage = escapePowerShellSingleQuotedString(message)
    const activation = launchUri
        ? `$xml.DocumentElement.SetAttribute('activationType', 'protocol')
    $xml.DocumentElement.SetAttribute('launch', '${escapePowerShellSingleQuotedString(launchUri)}')`
        : ""

    return `
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null

    $subtitle = '${safeSubtitle}'
    $message = '${safeMessage}'

    $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
    $xml.LoadXml('<toast><visual><binding template="ToastText02"><text id="1"></text><text id="2"></text></binding></visual></toast>')

    ${activation}
    $textNodes = $xml.GetElementsByTagName('text')
    $textNodes.Item(0).InnerText = $subtitle
    $textNodes.Item(1).InnerText = $message

    $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${NOTIFICATION_APP_ID}').Show($toast)
    `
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

async function notificationLink(target?: TaskFocusTarget): Promise<string | undefined> {
    if (!target || !HostProvider.isInitialized()) return undefined
    try {
        return await HostProvider.get().taskNotificationUri?.(target)
    } catch {
        Logger.warn("[Notifications] Task link unavailable; sending a text-only notification")
        return undefined
    }
}

async function showWindowsNotification(options: NotificationOptions): Promise<void> {
    const script = buildWindowsToastNotificationScript(options, await notificationLink(options.target))
    const encodedScript = encodePowerShellCommand(script)

    try {
        await execaImpl("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedScript])
    } catch {
        // Process errors include the complete encoded message and its activation link.
        throw new Error("Failed to show Windows notification")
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
                await showWindowsNotification(normalizedOptions)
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

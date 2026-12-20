import { FILESYSTEM_APPROVAL_KEYS } from "@shared/AutoApprovalSettings"
import type { UiTranslator } from "@/i18n/messages"
import { ActionMetadata } from "./types"

/** Translate by stable permission identity; metadata objects still travel unchanged to the settings owner. */
export function autoApproveText(action: ActionMetadata, field: "label" | "short", t: UiTranslator): string {
    return t(`chatInput.auto.${action.id}.${field}`)
}

const READ_ACTIONS: ActionMetadata[] = [
    {
        id: "readFiles",
        label: "Read project files",
        shortName: "Read",
        icon: "codicon-search",
        subAction: {
            id: "readFilesExternally",
            label: "Read all files",
            shortName: "Read (all)",
            icon: "codicon-folder-opened",
            parentActionId: "readFiles",
        },
    },
]

const WRITE_ACTIONS: ActionMetadata[] = [
    {
        id: "editFiles",
        label: "Edit project files",
        shortName: "Edit",
        icon: "codicon-edit",
        subAction: {
            id: "editFilesExternally",
            label: "Edit all files",
            shortName: "Edit (all)",
            icon: "codicon-files",
            parentActionId: "editFiles",
        },
    },
    {
        id: FILESYSTEM_APPROVAL_KEYS.change.workspace,
        label: "Create, copy, move or rename project files",
        shortName: "Move, rename, etc.",
        icon: "codicon-move",
        subAction: {
            id: FILESYSTEM_APPROVAL_KEYS.change.external,
            label: "Create, copy, move or rename all files",
            shortName: "Move, rename, etc. (all)",
            icon: "codicon-arrow-swap",
            parentActionId: FILESYSTEM_APPROVAL_KEYS.change.workspace,
        },
    },
    {
        id: FILESYSTEM_APPROVAL_KEYS.delete.workspace,
        label: "Delete project files",
        shortName: "Delete",
        icon: "codicon-trash",
        subAction: {
            id: FILESYSTEM_APPROVAL_KEYS.delete.external,
            label: "Delete all files",
            shortName: "Delete (all)",
            icon: "codicon-diff-removed",
            parentActionId: FILESYSTEM_APPROVAL_KEYS.delete.workspace,
        },
    },
]

const COMMAND_ACTIONS: ActionMetadata[] = [
    {
        id: "executeSafeCommands",
        label: "Execute safe commands",
        shortName: "Safe Commands",
        icon: "codicon-terminal",
        subAction: {
            id: "executeAllCommands",
            label: "Execute all commands",
            shortName: "All Commands",
            icon: "codicon-terminal-bash",
            parentActionId: "executeSafeCommands",
        },
    },
]

const FEATURE_ACTIONS: ActionMetadata[] = [
    {
        id: "useBrowser",
        label: "Use the browser",
        shortName: "Browser",
        icon: "codicon-browser",
    },
    {
        id: "useWeb",
        label: "Use Web",
        shortName: "Web",
        icon: "codicon-globe",
    },
    {
        id: "useMcp",
        label: "Use MCP servers",
        shortName: "MCP",
        icon: "codicon-server",
    },
    {
        id: "generateImages",
        label: "Generate images",
        shortName: "Images",
        icon: "codicon-device-camera",
    },
    {
        id: "focusChain",
        label: "Focus chain overrides",
        shortName: "Focus Chain",
        icon: "codicon-checklist",
    },
]

export const ACTION_GROUPS = [
    { id: "read", actions: READ_ACTIONS },
    { id: "write", actions: WRITE_ACTIONS },
    { id: "command", actions: COMMAND_ACTIONS },
    { id: "feature", actions: FEATURE_ACTIONS },
] as const
export const ACTION_METADATA = ACTION_GROUPS.flatMap((group) => group.actions)

export const NOTIFICATIONS_SETTING: ActionMetadata = {
    id: "enableNotifications",
    label: "Enable notifications",
    shortName: "Notifications",
    icon: "codicon-bell",
}

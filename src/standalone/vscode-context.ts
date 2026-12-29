import { mkdirSync } from "node:fs"
import { envFlagEnabled } from "@shared/env"
import os from "os"
import path from "path"
import type { Extension, ExtensionContext } from "vscode"
import { ExtensionKind, ExtensionMode } from "vscode"
import { URI } from "vscode-uri"
import { ExtensionRegistryInfo } from "@/registry"
import { log } from "./utils"
import { EnvironmentVariableCollection, MementoStore, readJson, SecretStore } from "./vscode-context-utils"

log("Running standalone Dline", ExtensionRegistryInfo.version)
log(`DLINE_ENVIRONMENT: ${process.env.DLINE_ENVIRONMENT}`)

// WE WILL HAVE TO MIGRATE THIS FROM DATA TO v1 LATER
const SETTINGS_SUBFOLDER = "data"

export function initializeContext(dlineDir?: string) {
    const resolvedDlineDir = dlineDir || process.env.DLINE_DIR || `${os.homedir()}/.dline`
    const DATA_DIR = path.join(resolvedDlineDir, SETTINGS_SUBFOLDER)
    const INSTALL_DIR = process.env.INSTALL_DIR || __dirname
    const WORKSPACE_STORAGE_DIR = process.env.WORKSPACE_STORAGE_DIR || path.join(DATA_DIR, "workspace")

    mkdirSync(DATA_DIR, { recursive: true })
    mkdirSync(WORKSPACE_STORAGE_DIR, { recursive: true })
    log("Using settings dir:", DATA_DIR)

    const EXTENSION_DIR = path.join(INSTALL_DIR, "extension")
    const EXTENSION_MODE = envFlagEnabled(process.env.IS_DEV) ? ExtensionMode.Development : ExtensionMode.Production

    const extension: Extension<void> = {
        id: ExtensionRegistryInfo.id,
        isActive: true,
        extensionPath: EXTENSION_DIR,
        extensionUri: URI.file(EXTENSION_DIR),
        packageJSON: readJson(path.join(EXTENSION_DIR, "package.json")),
        exports: undefined, // There are no API exports in the standalone version.
        activate: async () => {},
        extensionKind: ExtensionKind.UI,
    }

    const extensionContext: ExtensionContext = {
        extension: extension,
        extensionMode: EXTENSION_MODE,
        // The external host has no VS Code language-model consent service.
        languageModelAccessInformation: {
            onDidChange: () => ({ dispose() {} }),
            canSendRequest: () => undefined,
        },

        // Set up KV stores.
        globalState: new MementoStore(path.join(DATA_DIR, "globalState.json")),
        secrets: new SecretStore(path.join(DATA_DIR, "secrets.json")),

        // Set up URIs.
        storageUri: URI.file(WORKSPACE_STORAGE_DIR),
        storagePath: WORKSPACE_STORAGE_DIR, // Deprecated, not used in Dline.
        globalStorageUri: URI.file(DATA_DIR),
        globalStoragePath: DATA_DIR, // Deprecated, not used in Dline.

        // Logs are global per extension, not per workspace.
        logUri: URI.file(DATA_DIR),
        logPath: DATA_DIR, // Deprecated, not used in Dline.

        extensionUri: URI.file(EXTENSION_DIR),
        extensionPath: EXTENSION_DIR, // Deprecated, not used in Dline.
        asAbsolutePath: (relPath: string) => path.join(EXTENSION_DIR, relPath),

        subscriptions: [], // These need to be destroyed when the extension is deactivated.

        environmentVariableCollection: new EnvironmentVariableCollection(),

        // Workspace state is per project/workspace when WORKSPACE_STORAGE_DIR is provided by the host.
        workspaceState: new MementoStore(path.join(WORKSPACE_STORAGE_DIR, "workspaceState.json")),
    }

    log("Finished loading vscode context...")

    return {
        extensionContext,
        DATA_DIR,
        EXTENSION_DIR,
    }
}

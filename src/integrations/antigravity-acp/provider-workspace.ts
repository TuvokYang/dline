import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const ANTIGRAVITY_PROVIDER_AGENT_NAME = "dline-provider"

export const ANTIGRAVITY_PROVIDER_AGENT_CONTENT = `---
name: dline-provider
description: Pure text and reasoning provider hosted by Dline with no local CLI tools
mainAgent: true
tools: []
---

You are operating as a pure text and reasoning provider hosted inside Dline.
Never attempt to invoke built-in CLI tools, subagents, or local filesystem/shell utilities.
Follow the external host system instructions and output format (including XML tool tags) provided in the conversation verbatim.
`

export interface PreparedProviderWorkspace {
    readonly cwd: string
    readonly agentName: string
    readonly agentFilePath: string
}

function resolveUserTag(): string {
    if (typeof process.getuid === "function") {
        return String(process.getuid())
    }
    try {
        const username = os.userInfo().username.replace(/[^a-zA-Z0-9_-]/g, "_")
        return username || "user"
    } catch {
        return "user"
    }
}

function resolveWorkspaceDir(rootDir: string): string {
    const candidate = path.join(rootDir, `dline-antigravity-provider-${resolveUserTag()}`)
    try {
        const stat = fs.lstatSync(candidate)
        if (!stat.isSymbolicLink() && stat.isDirectory()) {
            return candidate
        }
        return fs.mkdtempSync(path.join(rootDir, "dline-antigravity-provider-"))
    } catch {
        fs.mkdirSync(candidate, { recursive: true, mode: 0o700 })
        return candidate
    }
}

/**
 * Prepare a clean, per-user workspace directory containing only Dline's zero-tool
 * `dline-provider` agent definition so Mode A runs without workspace rules/skills
 * or local CLI file/shell/search tools.
 */
export function ensureAntigravityProviderWorkspace(baseDir?: string): PreparedProviderWorkspace {
    const rootDir = baseDir ?? os.tmpdir()
    fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 })

    const workspaceDir = resolveWorkspaceDir(rootDir)
    const agentsDir = path.join(workspaceDir, ".agents", "agents")
    fs.mkdirSync(agentsDir, { recursive: true, mode: 0o700 })

    const agentFilePath = path.join(agentsDir, `${ANTIGRAVITY_PROVIDER_AGENT_NAME}.md`)
    let needsWrite = true
    try {
        const existing = fs.readFileSync(agentFilePath, "utf8")
        if (existing === ANTIGRAVITY_PROVIDER_AGENT_CONTENT) {
            needsWrite = false
        }
    } catch {
        needsWrite = true
    }

    if (needsWrite) {
        fs.writeFileSync(agentFilePath, ANTIGRAVITY_PROVIDER_AGENT_CONTENT, { encoding: "utf8", mode: 0o600 })
    }

    return {
        cwd: workspaceDir,
        agentName: ANTIGRAVITY_PROVIDER_AGENT_NAME,
        agentFilePath,
    }
}

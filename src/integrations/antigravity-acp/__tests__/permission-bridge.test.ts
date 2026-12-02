import path from "node:path"
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk"
import { DEFAULT_AUTO_APPROVAL_SETTINGS } from "@shared/AutoApprovalSettings"
import { describe, expect, it, vi } from "vitest"
import { evaluateAcpPermissionPolicy, handleDelegatedAcpPermission, rejectAllAcpPermissions } from "../permission-bridge"

const OPTIONS = [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" as const },
    { optionId: "allow_always", name: "Allow always", kind: "allow_always" as const },
    { optionId: "reject_once", name: "Reject once", kind: "reject_once" as const },
]

function makePermissionRequest(toolCall: RequestPermissionRequest["toolCall"]): RequestPermissionRequest {
    return {
        sessionId: "sess-1",
        toolCall,
        options: OPTIONS,
    }
}

describe("antigravity-acp permission bridge", () => {
    const cwd = path.resolve("/workspace/project")

    it("rejects all permissions unconditionally in Mode A", () => {
        const req = makePermissionRequest({
            toolCallId: "1",
            kind: "read",
            rawInput: { path: "README.md" },
        })
        expect(rejectAllAcpPermissions(req)).toEqual({
            outcome: { outcome: "selected", optionId: "reject_once" },
        })
    })

    it("auto-allows in-workspace reads with allow_once (never allow_always) when readFiles is enabled", async () => {
        const req = makePermissionRequest({
            toolCallId: "2",
            kind: "read",
            rawInput: { path: "src/index.ts" },
        })
        const promptUser = vi.fn(async () => false)
        const res = await handleDelegatedAcpPermission(req, {
            autoApprovalSettings: {
                ...DEFAULT_AUTO_APPROVAL_SETTINGS,
                actions: { ...DEFAULT_AUTO_APPROVAL_SETTINGS.actions, readFiles: true },
            },
            cwd,
            allowExplicitApproval: true,
            promptUser,
        })
        expect(res).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } })
        expect(promptUser).not.toHaveBeenCalled()
    })

    it("prompts or fails closed on in-workspace edits when editFiles is false (ignores parent subagent approval)", async () => {
        const req = makePermissionRequest({
            toolCallId: "3",
            kind: "edit",
            rawInput: { path: "src/index.ts" },
        })
        const settings = {
            ...DEFAULT_AUTO_APPROVAL_SETTINGS,
            actions: { ...DEFAULT_AUTO_APPROVAL_SETTINGS.actions, readFiles: true, editFiles: false },
        }

        // Background/batch run fails closed without prompting.
        const bgRes = await handleDelegatedAcpPermission(req, {
            autoApprovalSettings: settings,
            cwd,
            allowExplicitApproval: false,
        })
        expect(bgRes).toEqual({ outcome: { outcome: "selected", optionId: "reject_once" } })

        // Dynamic handoff check: becomes fail-closed once allowExplicitApproval() flips false.
        let interactive = false
        const handedOffRes = await handleDelegatedAcpPermission(req, {
            autoApprovalSettings: settings,
            cwd,
            allowExplicitApproval: () => interactive,
            promptUser: vi.fn(async () => true),
        })
        expect(handedOffRes).toEqual({ outcome: { outcome: "selected", optionId: "reject_once" } })

        // Single foreground run prompts and selects allow_once when confirmed.
        interactive = true
        const fgPrompt = vi.fn(async () => true)
        const fgRes = await handleDelegatedAcpPermission(req, {
            autoApprovalSettings: settings,
            cwd,
            allowExplicitApproval: () => interactive,
            promptUser: fgPrompt,
        })
        expect(fgPrompt).toHaveBeenCalledTimes(1)
        expect(fgRes).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } })
    })

    it("enforces manual_only ceilings even when yoloMode and editFiles are true", async () => {
        const req = makePermissionRequest({
            toolCallId: "4",
            kind: "edit",
            locations: [{ path: path.resolve("/outside/secret.txt") }],
        })
        const evalResult = evaluateAcpPermissionPolicy(req, {
            autoApprovalSettings: {
                ...DEFAULT_AUTO_APPROVAL_SETTINGS,
                actions: {
                    ...DEFAULT_AUTO_APPROVAL_SETTINGS.actions,
                    editFiles: true,
                    editFilesExternally: true,
                },
                ceilings: { edit_external: "manual_only" },
            },
            ceilings: { edit_external: "manual_only" },
            yoloMode: true,
            cwd,
            allowExplicitApproval: false,
        })
        expect(evalResult.decision).toBe("prompt")
    })

    it("blocks .agentignore paths and denied shell commands even under yoloMode", () => {
        const ignoreReq = makePermissionRequest({
            toolCallId: "5",
            kind: "read",
            rawInput: { path: ".env.production" },
        })
        const blockedByIgnore = evaluateAcpPermissionPolicy(ignoreReq, {
            autoApprovalSettings: DEFAULT_AUTO_APPROVAL_SETTINGS,
            yoloMode: true,
            cwd,
            ignoreController: {
                validateAccess: (target) => !target.includes(".env"),
                validateCommand: () => undefined,
            },
            allowExplicitApproval: true,
        })
        expect(blockedByIgnore.decision).toBe("reject")
        expect(blockedByIgnore.reason).toBe("agentignore_blocked")

        const cmdReq = makePermissionRequest({
            toolCallId: "6",
            kind: "execute",
            rawInput: { command: "rm -rf /tmp/foo" },
        })
        const blockedByCmd = evaluateAcpPermissionPolicy(cmdReq, {
            autoApprovalSettings: {
                ...DEFAULT_AUTO_APPROVAL_SETTINGS,
                actions: { ...DEFAULT_AUTO_APPROVAL_SETTINGS.actions, executeAllCommands: true },
            },
            yoloMode: true,
            cwd,
            commandPermissionController: {
                validateCommand: () => ({ allowed: false, reason: "denied" }),
            },
            allowExplicitApproval: true,
        })
        expect(blockedByCmd.decision).toBe("reject")
    })

    it("does not treat unconfigured commands as safe when only executeSafeCommands is enabled", () => {
        const cmdReq = makePermissionRequest({
            toolCallId: "7",
            kind: "execute",
            rawInput: { command: "curl https://example.com" },
        })
        const evalUnconfigured = evaluateAcpPermissionPolicy(cmdReq, {
            autoApprovalSettings: {
                ...DEFAULT_AUTO_APPROVAL_SETTINGS,
                actions: {
                    ...DEFAULT_AUTO_APPROVAL_SETTINGS.actions,
                    executeSafeCommands: true,
                    executeAllCommands: false,
                },
            },
            cwd,
            commandPermissionController: {
                validateCommand: () => ({ allowed: true, reason: "no_config" }),
            },
            allowExplicitApproval: false,
        })
        expect(evalUnconfigured.decision).toBe("prompt")

        const evalAllowlisted = evaluateAcpPermissionPolicy(cmdReq, {
            autoApprovalSettings: {
                ...DEFAULT_AUTO_APPROVAL_SETTINGS,
                actions: {
                    ...DEFAULT_AUTO_APPROVAL_SETTINGS.actions,
                    executeSafeCommands: true,
                    executeAllCommands: false,
                },
            },
            cwd,
            commandPermissionController: {
                validateCommand: () => ({ allowed: true, reason: "allowed" }),
            },
            allowExplicitApproval: false,
        })
        expect(evalAllowlisted.decision).toBe("auto_allow")
    })
})

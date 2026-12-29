import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { ToolUse } from "@core/assistant-message"
import type { IgnoreController } from "@core/ignore/IgnoreController"
import { resolveWorkspacePath } from "@core/workspace"
import { WorkspaceRootManager } from "@core/workspace/WorkspaceRootManager"
import { DEFAULT_AUTO_APPROVAL_SETTINGS } from "@shared/AutoApprovalSettings"
import { VcsType } from "@shared/multi-root/types"
import { AutoApprovalSettingsRequest } from "@shared/proto/dline/state"
import { DlineDefaultTool } from "@shared/tools"
import { describe, expect, it, vi } from "vitest"
import { resolvePermissionScope } from "../../../kernel/turn/approval-kind"
import { AccessMcpResourceHandler } from "../../../tools/handlers/AccessMcpResourceHandler"
import { ExecuteCommandToolHandler } from "../../../tools/handlers/ExecuteCommandToolHandler"
import { FilesystemOperationToolHandler } from "../../../tools/handlers/FilesystemOperationToolHandler"
import { GenerateImageToolHandler } from "../../../tools/handlers/GenerateImageToolHandler"
import { UseMcpToolHandler } from "../../../tools/handlers/UseMcpToolHandler"
import { WebFetchToolHandler } from "../../../tools/handlers/WebFetchToolHandler"
import { ToolExecutorCoordinator } from "../../../tools/ToolExecutorCoordinator"
import { ToolValidator } from "../../../tools/ToolValidator"
import { ProductionApprovalPolicyAdapter } from "../../policy/ProductionApprovalPolicyAdapter"
import { planProductionTool, planProviderTool } from "../production/ProductionToolPlanner"
import {
    prepareRegisteredToolAdmission,
    reviewRegisteredToolBoundary,
    type ToolAdmissionSnapshot,
} from "../ToolAdmissionRegistry"
import { TurnToolScheduler } from "../TurnToolScheduler"

function snapshot(overrides: Partial<ToolAdmissionSnapshot> = {}): ToolAdmissionSnapshot {
    return {
        taskId: "task-admission",
        cwd: "/workspace",
        workspaceRoots: ["/workspace"],
        settings: {
            ...DEFAULT_AUTO_APPROVAL_SETTINGS,
            actions: {
                ...DEFAULT_AUTO_APPROVAL_SETTINGS.actions,
                readFiles: false,
                readFilesExternally: false,
                editFiles: false,
                editFilesExternally: false,
            },
        },
        blanket: {},
        ...overrides,
    }
}

function block(name: DlineDefaultTool, params: ToolUse["params"]): ToolUse {
    return {
        type: "tool_use",
        name,
        params,
        partial: false,
        function_id: `function-${name}`,
        dline_tid: `dline-${name}`,
        ts: 1,
    }
}

describe("ToolAdmissionRegistry", () => {
    it.each([
        "backgroundExec",
        "vscodeTerminal",
    ] as const)("starts independent calls in %s without sharing a shell or read counter", async (terminalExecutionMode) => {
        const coordinator = new ToolExecutorCoordinator()
        const validator = new ToolValidator({} as IgnoreController)
        const agent = { task: "Inspect", context: "Local fixture" }
        const calls = [
            block(DlineDefaultTool.BASH, { command: "first", requires_approval: "false", synchronous: "true" }),
            block(DlineDefaultTool.BASH, { command: "second", requires_approval: "false", synchronous: "true" }),
            block(DlineDefaultTool.USE_SUBAGENT, agent),
            block(DlineDefaultTool.USE_SUBAGENT, { ...agent, task: "Review" }),
            block(DlineDefaultTool.USE_SUBAGENTS, { subagents: JSON.stringify([agent]) }),
            block(DlineDefaultTool.FILE_READ, { path: "src/a.ts" }),
            block(DlineDefaultTool.FILE_READ, { path: "./src/../src/a.ts" }),
            block(DlineDefaultTool.FILE_READ, { path: "src/b.ts" }),
            block(DlineDefaultTool.BASH, { command: "third", requires_approval: "false", background: "true" }),
            block(DlineDefaultTool.BASH, { command: "fourth", requires_approval: "false", background: "true" }),
        ]
        for (const name of new Set(calls.map((call) => call.name))) {
            coordinator.registerByName(name as DlineDefaultTool, validator)
        }
        const scheduler = new TurnToolScheduler({ readConfiguredLimit: () => undefined })
        const started = new Set<number>()
        let release!: () => void
        const held = new Promise<void>((resolve) => (release = resolve))
        const jobs = calls.map((call, index) => {
            const blockId = `block-${index}`
            const tool = { ...call, dline_tid: blockId, function_id: `call-${index}`, ts: index + 1 }
            const plan = planProductionTool(coordinator, tool, snapshot({ terminalExecutionMode, blanket: { approveAll: true } }))
            expect(plan.approval.kind).toBe("automatic")
            return scheduler.schedule({
                mode: "parallel",
                turnId: "turn",
                block: { ...plan, index, blockId, invocationRef: `ref-${index}` },
                run: async () => {
                    started.add(index)
                    await held
                },
            })
        })
        try {
            const expected = terminalExecutionMode === "backgroundExec" ? [0, 1, 2, 3, 4, 5, 7, 8, 9] : [0, 2, 3, 4, 5, 7, 8, 9]
            await vi.waitFor(() => expect([...started]).toEqual(expected))
        } finally {
            release()
            await Promise.all(jobs)
        }
        expect(started.size).toBe(calls.length)
    })

    it.each([
        { question: " ", options: '["A","B"]' },
        { question: "Which?", options: undefined },
        ...["[]", '["A"]', '["A","B","C","D","E","F"]', '["A"," "]', '["A",2]', '["A","B"', "null"].map((options) => ({
            question: "Which?",
            options,
        })),
    ])("returns a model-only correction for invalid follow-up %j", (params) => {
        const admission = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.ASK,
            block: block(DlineDefaultTool.ASK, params),
            description: "ask",
            snapshot: snapshot(),
            run: async () => undefined,
        })
        expect(admission).toMatchObject({
            outcome: "rejected",
            rejection: { reason: "invalid_parameters", presentation: "model_only", message: expect.stringMatching(/options/) },
        })
    })

    it.each([2, 5])("admits a question with %i choices", (count) => {
        const options = JSON.stringify(Array.from({ length: count }, (_, index) => `Choice ${index}`))
        const admission = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.ASK,
            block: block(DlineDefaultTool.ASK, { question: "Which?", options }),
            description: "ask",
            snapshot: snapshot(),
            run: async () => undefined,
        })
        expect(admission.outcome).toBe("admitted")
    })

    it("publishes inline previews without a dialog while preserving file ceilings and virtual read boundaries", () => {
        const preview = (params: ToolUse["params"], current = snapshot()) =>
            prepareRegisteredToolAdmission({
                canonicalToolName: DlineDefaultTool.PREVIEW,
                block: block(DlineDefaultTool.PREVIEW, params),
                description: "preview",
                snapshot: current,
                run: async () => undefined,
            })
        const change = JSON.stringify({
            kind: "create",
            title: "Chart",
            framework: "html",
            files: [{ path: "index.html", content: "<p>chart</p>" }],
        })
        for (const params of [
            { content: "<svg />" },
            { content: "<svg />", run: "true" },
            { change, run: "true" },
            { change, run: "false" },
            { path: "src/demo.svg" },
            { path: "clips/scene.MP4" },
        ]) {
            const result = preview(params)
            expect(result).toMatchObject({ outcome: "admitted", decision: { kind: "none" } })
            if (result.outcome !== "admitted") throw new Error("Missing preview admission")
            expect(result.presentation).toBeUndefined()
            expect(result.refreshDecision?.().decision.kind).toBe("none")
        }
        const strict = snapshot()
        const file = preview(
            { path: "src/demo.svg" },
            {
                ...strict,
                settings: { ...strict.settings, ceilings: { read_workspace: "manual_only" } },
            },
        )
        expect(file).toMatchObject({ outcome: "admitted", decision: { kind: "manual", scope: "read_workspace" } })
        if (file.outcome !== "admitted") throw new Error("Missing file preview admission")
        expect(JSON.parse(file.presentation?.body ?? "{}").path).toBe("src/demo.svg")
        const ref = { preview_id: "f8d5eed3-da79-43f9-8e8b-21fe568fff38", version_id: "3293d510-db61-4f2f-b6db-a71ec2520c35" }
        expect(preview({ ...ref, path: "index.html" })).toMatchObject({ decision: { scope: "read_workspace" } })
        expect(preview({ preview_id: ref.preview_id, path: "demo.svg" }).outcome).toBe("rejected")
        expect(preview({ ...ref, content: "<svg/>" }).outcome).toBe("rejected")
        expect(preview({ ...ref, change }).outcome).toBe("rejected")
        expect(preview({ content: "<p>text</p>", path: "demo.html" }).outcome).toBe("rejected")
        expect(preview({ path: "../demo.html" }).outcome).toBe("rejected")
        expect(preview({ path: "demo.html", run: "true" }).outcome).toBe("rejected")
        expect(preview({ path: "https://example.invalid/clip.webm" }).outcome).toBe("rejected")
        const forged = { kind: "link_video", video: { path: "secret.mp4", targetHash: "a".repeat(64) } }
        expect(preview({ change: JSON.stringify(forged) }).outcome).toBe("rejected")
        expect(preview({ content: `data:video/mp4;base64,${"A".repeat(262144)}` }).outcome).toBe("rejected")
    })

    it("returns an unstarted effect with declarative approval data", async () => {
        const run = vi.fn(async () => undefined)
        const admission = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.FILE_READ,
            block: block(DlineDefaultTool.FILE_READ, { path: "src/a.ts" }),
            description: "read src/a.ts",
            snapshot: snapshot(),
            run,
        })

        expect(admission.outcome).toBe("admitted")
        if (admission.outcome !== "admitted") throw new Error("expected admission")
        expect(admission.decision).toMatchObject({ kind: "manual", scope: "read_workspace" })
        expect(JSON.parse(admission.presentation?.body ?? "{}")).toMatchObject({ tool: "readFile" })
        expect(run).not.toHaveBeenCalled()
        await admission.run()
        expect(run).toHaveBeenCalledOnce()
    })

    it("honors a selected subagent tool even with scope auto-approval off, without bypassing a manual ceiling", () => {
        const prepare = (current: ToolAdmissionSnapshot) =>
            prepareRegisteredToolAdmission({
                canonicalToolName: DlineDefaultTool.FILE_READ,
                block: block(DlineDefaultTool.FILE_READ, { path: "src/a.ts" }),
                description: "read src/a.ts",
                snapshot: current,
                run: async () => undefined,
            })
        const child = snapshot({ inheritsApproval: true })
        expect(prepare(child)).toMatchObject({ outcome: "admitted", decision: { kind: "none", scope: "read_workspace" } })
        expect(prepare(snapshot())).toMatchObject({ decision: { kind: "manual", scope: "read_workspace" } })
        expect(prepare({ ...child, settings: { ...child.settings, ceilings: { read_workspace: "manual_only" } } })).toMatchObject(
            {
                decision: { kind: "manual", scope: "read_workspace", ceiling: "manual_only" },
            },
        )
    })

    it("presents a tool without a dedicated presentation as a neutral card, not as a phase report", () => {
        const admission = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.BROWSER,
            block: block(DlineDefaultTool.BROWSER, { action: "scroll_down" }),
            description: "[browser_action] scroll_down",
            snapshot: snapshot(),
            run: async () => undefined,
        })

        expect(admission.outcome).toBe("admitted")
        if (admission.outcome !== "admitted") throw new Error("expected admission")
        expect(admission.presentation?.ask).toBe("tool")
        expect(JSON.parse(admission.presentation?.body ?? "{}")).toMatchObject({
            tool: "genericTool",
            content: "[browser_action] scroll_down",
        })
    })

    it("uses both filesystem paths and preserves manual escalation without granting inherited approval", () => {
        const cwd = path.resolve("workspace")
        const other = path.resolve("other-root")
        const settings = {
            ...snapshot().settings,
            actions: { ...snapshot().settings.actions, editFiles: true, changeWorkspaceEntries: true },
        }
        const current = snapshot({ cwd, workspaceRoots: [cwd], settings, inheritsApproval: true })
        const params: ToolUse["params"] = {
            operation: "move",
            path: "source",
            destination_path: "dest",
            access: "read",
            scope: "workspace",
            is_safe: "true",
            requires_approval: "false",
        }
        const prepare = (overrides: ToolUse["params"], input = current) =>
            prepareRegisteredToolAdmission({
                canonicalToolName: DlineDefaultTool.FILESYSTEM_OPERATION,
                block: block(DlineDefaultTool.FILESYSTEM_OPERATION, { ...params, ...overrides }),
                description: "filesystem operation",
                snapshot: input,
                run: async () => undefined,
            })

        expect(prepare({})).toMatchObject({
            outcome: "admitted",
            decision: { kind: "automatic", scope: "edit_workspace" },
            lanes: ["filesystem", `write-path:${path.join(cwd, "source")}`, `write-path:${path.join(cwd, "dest")}`],
        })
        expect(prepare({ destination_path: "other/dest" })).toMatchObject({
            decision: { kind: "automatic", scope: "edit_workspace" },
        })
        const deleteCall = { operation: "delete", destination_path: undefined } as const
        expect(prepare(deleteCall)).toMatchObject({ decision: { kind: "manual", scope: "edit_workspace" } })
        const typedDelete = prepare({ ...deleteCall, entry_type: "directory", recursive: "true" })
        if (typedDelete.outcome !== "admitted") throw new Error("expected admission")
        expect(JSON.parse(typedDelete.presentation?.body ?? "{}").filesystemOperation).toMatchObject({
            status: "pending",
            operation: "delete",
            entryKind: "directory",
            recursive: true,
            isSafe: true,
        })
        const deleteOnly = {
            ...current,
            settings: {
                ...settings,
                actions: { ...settings.actions, changeWorkspaceEntries: false, deleteWorkspaceEntries: true },
            },
        }
        expect(prepare(deleteCall, deleteOnly)).toMatchObject({ decision: { kind: "automatic", scope: "edit_workspace" } })
        expect(prepare({}, deleteOnly)).toMatchObject({ decision: { kind: "manual", scope: "edit_workspace" } })
        expect(prepare({ overwrite: "true" })).toMatchObject({ decision: { kind: "manual", scope: "edit_workspace" } })
        expect(
            prepare(
                { overwrite: "true" },
                {
                    ...current,
                    settings: { ...settings, actions: { ...settings.actions, deleteWorkspaceEntries: true } },
                },
            ),
        ).toMatchObject({ decision: { kind: "automatic", scope: "edit_workspace" } })
        expect(prepare({ scope: "external" })).toMatchObject({ decision: { kind: "manual", scope: "edit_external" } })
        expect(prepare({ path: other })).toMatchObject({ decision: { kind: "manual", scope: "edit_external" } })
        expect(prepare({ requires_approval: "true" })).toMatchObject({ decision: { kind: "manual", scope: "edit_workspace" } })
        expect(prepare({ is_safe: "false", requires_approval: "true" })).toMatchObject({
            decision: { kind: "manual", scope: "edit_workspace" },
        })
        const outside = {
            ...current,
            settings: { ...settings, actions: { ...settings.actions, changeExternalEntries: true } },
        }
        expect(prepare({ destination_path: other }, outside)).toMatchObject({ decision: { kind: "automatic" } })
        for (const external of [{ path: other }, { destination_path: other }, { scope: "external" }]) {
            expect(prepare({ ...external, is_safe: "false" }, outside)).toMatchObject({
                decision: { kind: "manual", scope: "edit_external" },
            })
        }
        expect(
            prepare({ is_safe: "false", requires_approval: "true" }, { ...current, blanket: { approveAll: true } }),
        ).toMatchObject({
            decision: { kind: "automatic", scope: "edit_workspace" },
        })
        expect(prepare({ is_safe: "no" })).toMatchObject({ outcome: "rejected", rejection: { reason: "invalid_parameters" } })
        expect(prepare({ scope: undefined })).toMatchObject({ outcome: "rejected", rejection: { reason: "invalid_parameters" } })
        expect(prepare({ operation: "delete" })).toMatchObject({
            outcome: "rejected",
            rejection: { reason: "invalid_parameters" },
        })
        expect(prepare({ destination_path: "@unknown:foo" })).toMatchObject({ outcome: "rejected" })

        const external = prepare({ destination_path: other })
        if (external.outcome !== "admitted") throw new Error("expected admission")
        expect(external.decision).toMatchObject({ kind: "manual", scope: "edit_external" })
        expect(JSON.parse(external.presentation?.body ?? "{}")).toMatchObject({
            tool: "filesystemOperation",
            filesystemOperation: {
                operation: "move",
                source: "source",
                destination: other,
                scope: "external",
                destructive: true,
            },
        })
    })

    it.each([
        { operation: "create", path: "new", entry_type: "directory" },
        { operation: "copy", path: "a", destination_path: "b" },
        { operation: "move", path: "src/a", destination_path: "archive/a" },
        { operation: "move", path: "old", destination_path: "new" },
        { operation: "delete", path: "file.txt", entry_type: "file" },
        { operation: "delete", path: "build", entry_type: "directory", recursive: "true" },
    ] as const)("honors a workspace grant for flagged $operation $path and rechecks it before approval", async (params) => {
        const coordinator = new ToolExecutorCoordinator()
        coordinator.register(new FilesystemOperationToolHandler())
        const call = block(DlineDefaultTool.FILESYSTEM_OPERATION, {
            ...params,
            access: "write",
            scope: "workspace",
            is_safe: "false",
            requires_approval: "false",
        })
        const current = snapshot()
        const permission = params.operation === "delete" ? "deleteWorkspaceEntries" : "changeWorkspaceEntries"
        const settings = current.settings
        const plan = () => planProductionTool(coordinator, call, current)
        const pending = plan().approval
        if (pending.kind !== "manual") throw new Error("Expected a prompt without the workspace grant")
        expect(JSON.parse(pending.presentationRef).filesystemOperation).toMatchObject({
            status: "pending",
            isSafe: false,
            scope: "workspace",
        })
        settings.actions[permission] = true
        const { approval, attempt } = plan()
        expect(approval.kind).toBe("automatic")
        if (approval.kind !== "automatic") throw new Error("Missing automatic policy request")
        const input = { ...approval, attempt, blockId: call.dline_tid, signal: new AbortController().signal }
        const policy = new ProductionApprovalPolicyAdapter({ readSnapshot: () => ({ settings, ceilings: settings.ceilings }) })
        await expect(policy.evaluate(input)).resolves.toEqual({ approved: true })
        settings.ceilings = { edit_workspace: "manual_only" }
        expect(plan().approval.kind).toBe("manual")
        await expect(policy.evaluate(input)).resolves.toEqual({ approved: false })
        settings.ceilings = undefined
        settings.actions[permission] = false
        await expect(policy.evaluate(input)).resolves.toEqual({ approved: false })
    })

    it("round-trips sparse filesystem toggles and rechecks the applicable permission in the live policy", async () => {
        const wire = AutoApprovalSettingsRequest.create({
            metadata: {},
            version: 2,
            actions: { changeWorkspaceEntries: true, changeExternalEntries: false },
        })
        const patch = AutoApprovalSettingsRequest.decode(AutoApprovalSettingsRequest.encode(wire).finish()).actions
        expect(patch?.changeWorkspaceEntries).toBe(true)
        expect(patch?.changeExternalEntries).toBe(false)
        expect(patch?.deleteExternalEntries).toBeUndefined()
        let settings = {
            ...snapshot().settings,
            actions: { ...snapshot().settings.actions, editFiles: true, changeWorkspaceEntries: patch?.changeWorkspaceEntries },
        }
        const coordinator = new ToolExecutorCoordinator()
        coordinator.register(new FilesystemOperationToolHandler())
        const copy = block(DlineDefaultTool.FILESYSTEM_OPERATION, {
            operation: "copy",
            path: "source",
            destination_path: "dest",
            access: "write",
            scope: "workspace",
            is_safe: "true",
            requires_approval: "false",
        })
        const { approval, attempt } = planProductionTool(coordinator, copy, snapshot({ settings }))
        if (approval.kind !== "automatic") throw new Error("Expected automatic approval for copying")
        const input = { ...approval, attempt, blockId: copy.dline_tid, signal: new AbortController().signal }
        const policy = new ProductionApprovalPolicyAdapter({ readSnapshot: () => ({ settings }) })
        await expect(policy.evaluate(input)).resolves.toEqual({ approved: true })
        settings = { ...settings, actions: { ...settings.actions, changeWorkspaceEntries: false } }
        await expect(policy.evaluate(input)).resolves.toEqual({ approved: false })
        expect(planProductionTool(coordinator, copy, snapshot({ settings })).approval.kind).toBe("manual")
    })

    it.each([
        { operation: "delete", path: "tmp/probe.js", entry_type: "file" },
        { operation: "delete", path: "tmp/fixtures", entry_type: "directory", recursive: "true" },
        { operation: "move", path: "docs/a", destination_path: "archive/a", overwrite: "true" },
        { operation: "move", path: "docs/b", destination_path: "archive/b", overwrite: "true", is_safe: "false" },
    ] as const)("rechecks workspace deletion permission for $operation $path", async (params) => {
        const coordinator = new ToolExecutorCoordinator()
        coordinator.register(new FilesystemOperationToolHandler())
        const call = block(DlineDefaultTool.FILESYSTEM_OPERATION, {
            access: "write",
            scope: "workspace",
            is_safe: "true",
            requires_approval: "false",
            ...params,
        })
        const current = snapshot()
        const actions = {
            ...current.settings.actions,
            editFiles: false,
            changeWorkspaceEntries: true,
            deleteWorkspaceEntries: true,
        }
        const settings = { ...current.settings, actions }
        const plan = () => planProductionTool(coordinator, call, snapshot({ settings }))
        const { approval, attempt } = plan()
        if (approval.kind !== "automatic") throw new Error("Expected the matching workspace permissions to grant approval")
        const policy = new ProductionApprovalPolicyAdapter({ readSnapshot: () => ({ settings }) })
        const input = { ...approval, attempt, blockId: call.dline_tid, signal: new AbortController().signal }
        await expect(policy.evaluate(input)).resolves.toEqual({ approved: true })
        settings.actions = { ...actions, deleteWorkspaceEntries: false }
        expect(plan().approval.kind).toBe("manual")
        await expect(policy.evaluate(input)).resolves.toEqual({ approved: false })
    })

    it("allows an approved operation on the link entry but not through a link outside the approved root", async () => {
        const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "dline-fs-admission-"))
        const cwd = path.join(sandbox, "workspace")
        const external = path.join(sandbox, "external")
        try {
            await fs.mkdir(cwd)
            await fs.mkdir(external)
            await fs.symlink(external, path.join(cwd, "ref"), process.platform === "win32" ? "junction" : "dir")
            const current = snapshot({ cwd, workspaceRoots: [cwd] })
            const tool = DlineDefaultTool.FILESYSTEM_OPERATION
            const remove = block(tool, {
                operation: "delete",
                path: "ref",
                access: "write",
                scope: "workspace",
                is_safe: "false",
                requires_approval: "true",
            })
            await expect(reviewRegisteredToolBoundary(remove, tool, current)).resolves.toMatchObject({
                outcome: "approved",
                canonicalPaths: [path.join(cwd, "ref")],
            })
            const inside = { ...remove, params: { ...remove.params, path: path.join("ref", "inside") } }
            const run = vi.fn(async () => undefined)
            const admission = prepareRegisteredToolAdmission({
                canonicalToolName: tool,
                block: inside,
                description: "delete",
                snapshot: current,
                run,
            })
            expect(admission).toMatchObject({ outcome: "admitted", decision: { kind: "manual", scope: "edit_workspace" } })
            if (admission.outcome !== "admitted") throw new Error("expected admission")
            expect(run).not.toHaveBeenCalled()
            await expect(admission.run()).rejects.toMatchObject({ code: "scope_widened" })
            expect(run).not.toHaveBeenCalled()
            expect((await fs.lstat(path.join(cwd, "ref"))).isSymbolicLink()).toBe(true)
        } finally {
            await fs.rm(sandbox, { recursive: true, force: true })
        }
    })

    it("uses the image handler's typed presentation for manual approval", () => {
        const coordinator = new ToolExecutorCoordinator()
        coordinator.register(new GenerateImageToolHandler())
        const result = coordinator.prepareAdmission(
            block(DlineDefaultTool.GENERATE_IMAGE, { prompt: "A blue owl", count: "2" }),
            snapshot({
                settings: {
                    ...snapshot().settings,
                    actions: { ...snapshot().settings.actions, generateImages: false },
                },
            }),
            async () => undefined,
        )

        expect(result.outcome).toBe("admitted")
        if (result.outcome !== "admitted") throw new Error("expected admission")
        expect(result.decision.kind).toBe("manual")
        expect(JSON.parse(result.presentation?.body ?? "{}")).toMatchObject({
            tool: "generateImage",
            imageGeneration: {
                schemaVersion: 1,
                status: "awaiting_approval",
                requestId: `dline-${DlineDefaultTool.GENERATE_IMAGE}`,
                prompt: "A blue owl",
                count: 2,
            },
        })
    })

    it("presents MCP approvals as the typed request the approval card reads", () => {
        // The card reads camelCase serverName/toolName/type; the raw snake_case
        // tool-call parameters rendered an empty server and the wrong action.
        const coordinator = new ToolExecutorCoordinator()
        coordinator.register(new UseMcpToolHandler())
        coordinator.register(new AccessMcpResourceHandler())
        const manual = snapshot({
            settings: { ...snapshot().settings, actions: { ...snapshot().settings.actions, useMcp: false } },
            mcpToolAutoApprove: false,
        })

        const toolCall = coordinator.prepareAdmission(
            block(DlineDefaultTool.MCP_USE, { server_name: "docs", tool_name: "search", arguments: '{"q":"owl"}' }),
            manual,
            async () => undefined,
        )
        const resourceRead = coordinator.prepareAdmission(
            block(DlineDefaultTool.MCP_ACCESS, { server_name: "docs", uri: "docs://index" }),
            manual,
            async () => undefined,
        )

        if (toolCall.outcome !== "admitted" || resourceRead.outcome !== "admitted") throw new Error("expected admission")
        expect(toolCall.decision.kind).toBe("manual")
        expect(toolCall.presentation?.ask).toBe("use_mcp_server")
        expect(JSON.parse(toolCall.presentation?.body ?? "{}")).toEqual({
            type: "use_mcp_tool",
            serverName: "docs",
            toolName: "search",
            arguments: '{"q":"owl"}',
        })
        expect(resourceRead.decision.kind).toBe("manual")
        expect(resourceRead.presentation?.ask).toBe("use_mcp_server")
        expect(JSON.parse(resourceRead.presentation?.body ?? "{}")).toEqual({
            type: "access_mcp_resource",
            serverName: "docs",
            uri: "docs://index",
        })
    })

    it.each([
        { useWeb: false, legacyPrompt: false, expected: "manual" },
        { useWeb: true, legacyPrompt: false, expected: "automatic" },
        { useWeb: false, legacyPrompt: true, expected: "manual" },
        { useWeb: true, legacyPrompt: true, expected: "automatic" },
    ])("admits Web Fetch and preserves $expected approval with legacyPrompt=$legacyPrompt", ({
        useWeb,
        legacyPrompt,
        expected,
    }) => {
        const coordinator = new ToolExecutorCoordinator()
        coordinator.register(new WebFetchToolHandler())
        const run = vi.fn(async () => undefined)
        const call = block(DlineDefaultTool.WEB_FETCH, {
            url: "https://example.com/page",
            ...(legacyPrompt ? { prompt: "Historical optional input" } : {}),
        })
        const input = snapshot({
            settings: { ...snapshot().settings, actions: { ...snapshot().settings.actions, useWeb } },
        })

        const admission = coordinator.prepareAdmission(call, input, run)
        const plan = planProductionTool(coordinator, call, input)

        expect(admission.outcome).toBe("admitted")
        if (admission.outcome !== "admitted") throw new Error("expected Web Fetch admission")
        expect(admission.decision).toMatchObject({ kind: expected, scope: "web" })
        expect(plan.approval.kind).toBe(expected)
        if (!useWeb) {
            expect(plan.approval).toMatchObject({ kind: "manual", presentationAsk: "tool" })
            if (plan.approval.kind !== "manual") throw new Error("expected manual Web Fetch approval")
            expect(JSON.parse(plan.approval.presentationRef)).toMatchObject({ tool: "webFetch" })
        }
        expect(run).not.toHaveBeenCalled()
    })

    it("still rejects Web Fetch without a URL when the historical prompt is present", () => {
        const run = vi.fn(async () => undefined)
        const admission = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.WEB_FETCH,
            block: block(DlineDefaultTool.WEB_FETCH, { prompt: "Historical optional input" }),
            description: "fetch page",
            snapshot: snapshot(),
            run,
        })

        expect(admission).toEqual({
            outcome: "rejected",
            rejection: {
                reason: "invalid_parameters",
                message: "Missing required parameter 'url' for tool 'web_fetch'.",
            },
        })
        expect(run).not.toHaveBeenCalled()
    })

    it("rejects invalid parameters without constructing or running an effect", () => {
        const run = vi.fn(async () => undefined)
        const result = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.SEARCH,
            block: block(DlineDefaultTool.SEARCH, { path: "src" }),
            description: "search src",
            snapshot: snapshot(),
            run,
        })

        expect(result).toEqual({
            outcome: "rejected",
            rejection: {
                reason: "invalid_parameters",
                message: "Missing required parameter 'regex' for tool 'search_files'.",
            },
        })
        expect(run).not.toHaveBeenCalled()
    })

    it("rejects an unregistered tool at the coordinator boundary", () => {
        const coordinator = new ToolExecutorCoordinator()
        const run = vi.fn(async () => undefined)
        const result = coordinator.prepareAdmission(block(DlineDefaultTool.FILE_READ, { path: "a.ts" }), snapshot(), run)

        expect(result).toEqual({
            outcome: "rejected",
            rejection: { reason: "unsupported_tool", message: "No handler registered for tool: read_file" },
        })
        expect(run).not.toHaveBeenCalled()
    })

    it("classifies paths lexically without reading the target", () => {
        const result = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.FILE_READ,
            block: block(DlineDefaultTool.FILE_READ, { path: "../outside.txt" }),
            description: "read outside",
            snapshot: snapshot({
                settings: {
                    ...snapshot().settings,
                    actions: { ...snapshot().settings.actions, readFilesExternally: true },
                },
            }),
            run: async () => undefined,
        })

        expect(result.outcome).toBe("admitted")
        if (result.outcome !== "admitted") throw new Error("expected admission")
        expect(result.decision).toMatchObject({ kind: "automatic", scope: "read_external" })
    })

    it("mirrors multi-root unknown-hint fallback before classifying scope", async () => {
        const primaryRoot = path.resolve("/workspace/primary")
        const secondaryRoot = path.resolve("/workspace/secondary")
        const run = vi.fn(async () => undefined)
        const result = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.FILE_READ,
            block: block(DlineDefaultTool.FILE_READ, { path: "@missing:../outside/secret.txt" }),
            description: "read unknown workspace hint",
            snapshot: snapshot({
                cwd: primaryRoot,
                workspaceRoots: [primaryRoot, secondaryRoot],
                workspaceRootEntries: [
                    { name: "frontend", path: primaryRoot },
                    { name: "backend", path: secondaryRoot },
                ],
                primaryWorkspaceRoot: primaryRoot,
                isMultiRootEnabled: true,
                settings: {
                    ...snapshot().settings,
                    actions: { ...snapshot().settings.actions, readFiles: true, readFilesExternally: true },
                    ceilings: { read_external: "manual_only" },
                },
            }),
            run,
        })

        expect(result).toMatchObject({ outcome: "admitted", decision: { kind: "manual", scope: "read_external" } })
        if (result.outcome !== "admitted" || !result.confirm) throw new Error("expected scope confirmation")
        const confirmed = await result.confirm()
        if (confirmed.outcome !== "admitted") throw new Error("expected confirmed admission")
        expect(confirmed.decision).toMatchObject({ kind: "manual", scope: "read_external", ceiling: "manual_only" })
        expect(run).not.toHaveBeenCalled()
    })

    it("keeps junction planning lexical and rejects canonical widening only when execution starts", async () => {
        const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "dline-admission-junction-"))
        try {
            const workspaceDir = path.join(temporaryRoot, "workspace")
            const externalDir = path.join(temporaryRoot, "external")
            const linkedDir = path.join(workspaceDir, "linked-outside")
            await fs.mkdir(workspaceDir)
            await fs.mkdir(externalDir)
            await fs.symlink(externalDir, linkedDir, process.platform === "win32" ? "junction" : "dir")
            const run = vi.fn(async () => undefined)
            const result = prepareRegisteredToolAdmission({
                canonicalToolName: DlineDefaultTool.FILE_NEW,
                block: block(DlineDefaultTool.FILE_NEW, {
                    path: path.relative(workspaceDir, path.join(linkedDir, "proof.txt")),
                    content: "proof",
                }),
                description: "write proof",
                snapshot: snapshot({
                    cwd: workspaceDir,
                    workspaceRoots: [workspaceDir],
                    settings: {
                        ...snapshot().settings,
                        actions: { ...snapshot().settings.actions, editFiles: true, editFilesExternally: false },
                        ceilings: { edit_external: "manual_only" },
                    },
                }),
                run,
            })

            expect(result).toMatchObject({ outcome: "admitted", decision: { kind: "automatic", scope: "edit_workspace" } })
            if (result.outcome !== "admitted" || !result.confirm) throw new Error("expected pure confirmation hook")
            const confirmed = await result.confirm()
            expect(confirmed).toMatchObject({ outcome: "admitted", decision: { kind: "automatic", scope: "edit_workspace" } })
            await expect(result.run()).rejects.toMatchObject({ code: "scope_widened" })
            expect(run).not.toHaveBeenCalled()
        } finally {
            await fs.rm(temporaryRoot, { recursive: true, force: true })
        }
    })

    it("fails closed after approval when a canonical target widens beyond lexical workspace scope", async () => {
        const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "dline-boundary-review-junction-"))
        try {
            const workspaceDir = path.join(temporaryRoot, "workspace")
            const externalDir = path.join(temporaryRoot, "external")
            const linkedDir = path.join(workspaceDir, "linked-outside")
            await fs.mkdir(workspaceDir)
            await fs.mkdir(externalDir)
            await fs.symlink(externalDir, linkedDir, process.platform === "win32" ? "junction" : "dir")
            const toolBlock = block(DlineDefaultTool.FILE_NEW, {
                path: path.relative(workspaceDir, path.join(linkedDir, "proof.txt")),
                content: "proof",
            })

            await expect(
                reviewRegisteredToolBoundary(
                    toolBlock,
                    DlineDefaultTool.FILE_NEW,
                    snapshot({ cwd: workspaceDir, workspaceRoots: [workspaceDir] }),
                ),
            ).resolves.toEqual({ outcome: "rejected", code: "scope_widened" })
        } finally {
            await fs.rm(temporaryRoot, { recursive: true, force: true })
        }
    })

    it("keeps confirmed project replace_text targets under project edit approval", async () => {
        const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "dline-replace-text-project-"))
        try {
            const workspaceDir = path.join(temporaryRoot, "workspace")
            await fs.mkdir(path.join(workspaceDir, "src"), { recursive: true })
            await fs.writeFile(path.join(workspaceDir, "src", "target.ts"), "const oldName = 1\n", "utf8")
            const run = vi.fn(async () => undefined)
            const result = prepareRegisteredToolAdmission({
                canonicalToolName: DlineDefaultTool.REPLACE_TEXT,
                block: block(DlineDefaultTool.REPLACE_TEXT, {
                    file_pattern: "src/*.ts",
                    find: "oldName",
                    replace: "newName",
                }),
                description: "replace project text",
                snapshot: snapshot({
                    cwd: workspaceDir,
                    workspaceRoots: [workspaceDir],
                    settings: {
                        ...snapshot().settings,
                        actions: { ...snapshot().settings.actions, editFiles: true, editFilesExternally: false },
                    },
                }),
                run,
            })

            expect(result).toMatchObject({ outcome: "admitted", decision: { kind: "automatic", scope: "edit_workspace" } })
            if (result.outcome !== "admitted" || !result.confirm) throw new Error("expected replace_text scope confirmation")
            const confirmed = await result.confirm()
            if (confirmed.outcome !== "admitted") throw new Error("expected confirmed replace_text admission")
            expect(confirmed.decision).toMatchObject({ kind: "automatic", scope: "edit_workspace" })
            expect(run).not.toHaveBeenCalled()
        } finally {
            await fs.rm(temporaryRoot, { recursive: true, force: true })
        }
    })

    it("keeps replace_text planning lexical and rejects canonical widening only when execution starts", async () => {
        const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "dline-replace-text-junction-"))
        try {
            const workspaceDir = path.join(temporaryRoot, "workspace")
            const externalDir = path.join(temporaryRoot, "external")
            const linkedDir = path.join(workspaceDir, "linked-outside")
            await fs.mkdir(workspaceDir)
            await fs.mkdir(externalDir)
            await fs.writeFile(path.join(externalDir, "target.ts"), "const oldName = 1\n", "utf8")
            await fs.symlink(externalDir, linkedDir, process.platform === "win32" ? "junction" : "dir")
            const run = vi.fn(async () => undefined)
            const result = prepareRegisteredToolAdmission({
                canonicalToolName: DlineDefaultTool.REPLACE_TEXT,
                block: block(DlineDefaultTool.REPLACE_TEXT, {
                    file_pattern: "linked-outside/*.ts",
                    find: "oldName",
                    replace: "newName",
                }),
                description: "replace linked text",
                snapshot: snapshot({
                    cwd: workspaceDir,
                    workspaceRoots: [workspaceDir],
                    settings: {
                        ...snapshot().settings,
                        actions: { ...snapshot().settings.actions, editFiles: true, editFilesExternally: false },
                        ceilings: { edit_external: "manual_only" },
                    },
                }),
                run,
            })

            expect(result).toMatchObject({ outcome: "admitted", decision: { kind: "automatic", scope: "edit_workspace" } })
            if (result.outcome !== "admitted" || !result.confirm) throw new Error("expected pure confirmation hook")
            const confirmed = await result.confirm()
            expect(confirmed).toMatchObject({ outcome: "admitted", decision: { kind: "automatic", scope: "edit_workspace" } })
            await expect(result.run()).rejects.toMatchObject({ code: "scope_widened" })
            expect(run).not.toHaveBeenCalled()
        } finally {
            await fs.rm(temporaryRoot, { recursive: true, force: true })
        }
    })

    it("classifies every apply_patch target before exposing the retained effect", async () => {
        const run = vi.fn(async () => undefined)
        const result = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.APPLY_PATCH,
            block: block(DlineDefaultTool.APPLY_PATCH, {
                input: [
                    "*** Begin Patch",
                    "*** Update File: src/in-workspace.ts",
                    "@@",
                    "-old",
                    "+new",
                    "*** Add File: ../outside.txt",
                    "+outside",
                    "*** End Patch",
                ].join("\n"),
            }),
            description: "apply mixed-scope patch",
            snapshot: snapshot({
                settings: {
                    ...snapshot().settings,
                    actions: { ...snapshot().settings.actions, editFiles: true, editFilesExternally: true },
                    ceilings: { edit_external: "manual_only" },
                },
            }),
            run,
        })

        expect(result).toMatchObject({ outcome: "admitted", decision: { kind: "manual", scope: "edit_external" } })
        if (result.outcome !== "admitted" || !result.confirm) throw new Error("expected scope confirmation")
        const confirmed = await result.confirm()
        if (confirmed.outcome !== "admitted") throw new Error("expected confirmed admission")
        expect(confirmed.decision).toMatchObject({ kind: "manual", scope: "edit_external", ceiling: "manual_only" })
        expect(run).not.toHaveBeenCalled()
    })

    it.each([
        [
            "marker-like POSIX path",
            ["*** Begin Patch", "*** Add File: ../outside/***.txt", "+outside", "*** End Patch"].join("\n"),
        ],
        [
            "move destination",
            [
                "*** Begin Patch",
                "*** Update File: src/source.ts",
                "*** Move to: ../outside/moved.ts",
                "@@",
                "-old",
                "+new",
                "*** End Patch",
            ].join("\n"),
        ],
    ] as const)("does not drop the apply_patch %s from scope classification", async (_caseName, input) => {
        const run = vi.fn(async () => undefined)
        const result = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.APPLY_PATCH,
            block: block(DlineDefaultTool.APPLY_PATCH, { input }),
            description: "apply external patch target",
            snapshot: snapshot({
                settings: {
                    ...snapshot().settings,
                    actions: { ...snapshot().settings.actions, editFiles: true, editFilesExternally: true },
                    ceilings: { edit_external: "manual_only" },
                },
            }),
            run,
        })

        expect(result).toMatchObject({ outcome: "admitted", decision: { kind: "manual", scope: "edit_external" } })
        if (result.outcome !== "admitted" || !result.confirm) throw new Error("expected scope confirmation")
        const confirmed = await result.confirm()
        if (confirmed.outcome !== "admitted") throw new Error("expected confirmed admission")
        expect(confirmed.decision).toMatchObject({ kind: "manual", scope: "edit_external", ceiling: "manual_only" })
        expect(run).not.toHaveBeenCalled()
    })

    it("classifies every remaining tool by the resource class it reaches", () => {
        expect(resolvePermissionScope(DlineDefaultTool.FIND_REFERENCES)).toBe("read_workspace")
        expect(resolvePermissionScope(DlineDefaultTool.RENAME)).toBe("edit_workspace")
        expect(resolvePermissionScope(DlineDefaultTool.KILL_COMMAND)).toBe("terminate_command")
        expect(resolvePermissionScope(DlineDefaultTool.MCP_DOCS)).toBe("mcp")
        expect(resolvePermissionScope(DlineDefaultTool.LOAD_MCP)).toBe("mcp")
        expect(resolvePermissionScope(DlineDefaultTool.LOAD_SKILL)).toBe("read_workspace")
        expect(resolvePermissionScope(DlineDefaultTool.LOAD_WORKFLOW)).toBe("read_workspace")
        expect(resolvePermissionScope(DlineDefaultTool.GENERATE_EXPLANATION)).toBe("read_workspace")
        expect(resolvePermissionScope(DlineDefaultTool.SUMMARIZE_TASK)).toBe("read_workspace")
        expect(resolvePermissionScope(DlineDefaultTool.SPAWN_TASK)).toBe("subagent")
        expect(resolvePermissionScope(DlineDefaultTool.REPORT_BUG)).toBe("web")
    })

    // The workspace toggle the user granted has to reach a symbol tool aimed at
    // a workspace file. Charging it to the external permission instead withheld
    // nothing, because the language server's result set was never what the
    // approval gated.
    it.each([
        [DlineDefaultTool.FIND_REFERENCES, { file_path: "src/a.ts", line: "1", character: "1" }, "read_workspace"],
        [DlineDefaultTool.RENAME, { file_path: "src/a.ts", line: "1", character: "1", new_name: "renamed" }, "edit_workspace"],
    ] as const)("admits %s under the workspace permission its target belongs to", async (toolName, params, scope) => {
        const run = vi.fn(async () => undefined)
        const result = prepareRegisteredToolAdmission({
            canonicalToolName: toolName,
            block: block(toolName, params),
            description: `run ${toolName}`,
            snapshot: snapshot({
                settings: {
                    ...snapshot().settings,
                    actions: {
                        ...snapshot().settings.actions,
                        readFiles: true,
                        readFilesExternally: false,
                        editFiles: true,
                        editFilesExternally: false,
                    },
                },
            }),
            run,
        })

        expect(result).toMatchObject({ outcome: "admitted", decision: { kind: "automatic", scope } })
        if (result.outcome !== "admitted" || !result.confirm) throw new Error("expected scope confirmation")
        const confirmed = await result.confirm()
        expect(confirmed).toMatchObject({ outcome: "admitted", decision: { kind: "automatic", scope } })
        expect(run).not.toHaveBeenCalled()
    })

    it.each([
        [DlineDefaultTool.FIND_REFERENCES, { file_path: "src/a.ts", line: "1", character: "1" }, "read_workspace"],
        [DlineDefaultTool.RENAME, { file_path: "src/a.ts", line: "1", character: "1", new_name: "renamed" }, "edit_workspace"],
    ] as const)("keeps %s behind a ceiling configured on the scope it resolves to", (toolName, params, scope) => {
        const run = vi.fn(async () => undefined)
        const result = prepareRegisteredToolAdmission({
            canonicalToolName: toolName,
            block: block(toolName, params),
            description: `run ${toolName}`,
            snapshot: snapshot({
                settings: {
                    ...snapshot().settings,
                    actions: {
                        ...snapshot().settings.actions,
                        readFiles: true,
                        readFilesExternally: true,
                        editFiles: true,
                        editFilesExternally: true,
                    },
                    ceilings: { read_workspace: "manual_only", edit_workspace: "manual_only" },
                },
            }),
            run,
        })

        expect(result).toMatchObject({ outcome: "admitted", decision: { kind: "manual", scope, ceiling: "manual_only" } })
        expect(run).not.toHaveBeenCalled()
    })

    it("pins only unqualified commands before admission and never grants an external default", async () => {
        const coordinator = new ToolExecutorCoordinator()
        coordinator.register(new ExecuteCommandToolHandler())
        const cwd = path.resolve("project")
        const other = path.resolve("other")
        const linked = path.resolve("linked")
        const state = snapshot({ cwd, workspaceRoots: [cwd, other], blanket: { approveAll: true }, isMultiRootEnabled: true })
        const call = block(DlineDefaultTool.BASH, { command: "echo ok", requires_approval: "false" })
        const seen: Array<string | undefined> = []
        const read = (input: ToolUse) => {
            seen.push(input.params.workdirectory)
            return state
        }
        const first = planProviderTool(coordinator, call, read, linked)
        const next = await planProviderTool(coordinator, call, read, other)
        const pending = await first
        expect(pending.approval).toMatchObject({ kind: "manual", presentationWorkingDirectory: linked })
        expect(pending.executionInput?.workdirectory).toBe(linked)
        expect(next.approval.kind).toBe("automatic")
        expect(next.executionInput?.workdirectory).toBe(other)
        expect(call.params.workdirectory).toBeUndefined()
        for (const params of [{ workdirectory: "explicit" }, { command: "@other:echo ok" }]) {
            const explicit = { ...call, params: { ...call.params, ...params } }
            expect((await planProviderTool(coordinator, explicit, read, linked)).executionInput).toBeUndefined()
        }
        expect(seen).toEqual([linked, other, "explicit", undefined])
        const hinted = (name: string) => ({ ...call, params: { ...call.params, command: `@${name}:echo ok` } })
        const unknown = await planProviderTool(coordinator, hinted("missing"), read, linked)
        expect(unknown.approval).toMatchObject({ kind: "manual", presentationWorkingDirectory: linked })
        expect((await planProviderTool(coordinator, hinted("other"), read, linked)).approval.kind).toBe("automatic")
    })

    it("resolves selected roots, external trees and explicit paths identically at admission and execution", async () => {
        const primary = path.resolve("project")
        const other = path.resolve("other")
        const linked = path.resolve("linked")
        const roots = [primary, other].map((dir) => ({ name: path.basename(dir), path: dir, vcs: VcsType.Git }))
        const manager = new WorkspaceRootManager(roots)
        for (const [cwd, target, expected, scope] of [
            [other, "item", path.join(other, "item"), "read_workspace"],
            [linked, "item", path.join(linked, "item"), "read_external"],
            [linked, "@project:item", path.join(primary, "item"), "read_workspace"],
            [other, path.join(linked, "item"), path.join(linked, "item"), "read_external"],
        ]) {
            const tool = block(DlineDefaultTool.FILE_READ, { path: target })
            const state = snapshot({
                cwd,
                workspaceRoots: [primary, other],
                workspaceRootEntries: roots,
                primaryWorkspaceRoot: primary,
                isMultiRootEnabled: true,
            })
            const admission = prepareRegisteredToolAdmission({
                canonicalToolName: DlineDefaultTool.FILE_READ,
                block: tool,
                snapshot: state,
                description: "read",
                run: async () => undefined,
            })
            expect(admission).toMatchObject({ outcome: "admitted", decision: { scope } })
            expect(resolveWorkspacePath({ cwd, workspaceManager: manager, isMultiRootEnabled: true }, target)).toMatchObject({
                absolutePath: expected,
            })
            const boundary = await reviewRegisteredToolBoundary(tool, DlineDefaultTool.FILE_READ, state)
            expect(boundary).toMatchObject({ outcome: "approved", canonicalPaths: [expected] })
        }
        expect(manager.getPrimaryRoot()?.path).toBe(primary)
    })

    it("projects the lexical command workdirectory before target I/O", () => {
        const inputSnapshot = snapshot({
            settings: {
                ...snapshot().settings,
                actions: { ...snapshot().settings.actions, executeAllCommands: false },
            },
        })
        const result = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.BASH,
            block: block(DlineDefaultTool.BASH, {
                command: "echo ok",
                requires_approval: "true",
                workdirectory: "commands",
            }),
            description: "execute command",
            snapshot: inputSnapshot,
            run: async () => undefined,
        })

        expect(result.outcome).toBe("admitted")
        if (result.outcome !== "admitted") throw new Error("expected admission")
        expect(result.decision).toMatchObject({ kind: "manual", scope: "command_all" })
        expect(result.presentation?.body).toBe("echo ok")
        expect(result.presentation?.commandWorkingDirectory).toBe(path.resolve(inputSnapshot.cwd, "commands"))
    })

    it("combines the MCP category toggle with the per-tool gate in the single resolver", () => {
        const settings = {
            ...snapshot().settings,
            actions: { ...snapshot().settings.actions, useMcp: true },
        }
        const unresolvedTool = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.MCP_USE,
            block: block(DlineDefaultTool.MCP_USE, { server_name: "docs", tool_name: "search" }),
            description: "use MCP",
            snapshot: snapshot({ settings }),
            run: async () => undefined,
        })
        const disabledTool = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.MCP_USE,
            block: block(DlineDefaultTool.MCP_USE, { server_name: "docs", tool_name: "search" }),
            description: "use MCP",
            snapshot: snapshot({ settings, mcpToolAutoApprove: false }),
            run: async () => undefined,
        })
        const blanket = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.MCP_USE,
            block: block(DlineDefaultTool.MCP_USE, { server_name: "docs", tool_name: "search" }),
            description: "use MCP",
            snapshot: snapshot({ settings, mcpToolAutoApprove: false, blanket: { approveAll: true } }),
            run: async () => undefined,
        })

        expect(unresolvedTool).toMatchObject({ outcome: "admitted", decision: { kind: "manual", scope: "mcp" } })
        expect(disabledTool).toMatchObject({ outcome: "admitted", decision: { kind: "manual", scope: "mcp" } })
        expect(blanket).toMatchObject({ outcome: "admitted", decision: { kind: "automatic", scope: "mcp" } })
    })

    it("requires approval for spawn_task even when the subagent scope toggle is on", () => {
        const settings = {
            ...snapshot().settings,
            actions: { ...snapshot().settings.actions, readFiles: true },
        }
        const spawnBlock = () => block(DlineDefaultTool.SPAWN_TASK, { task: "Investigate", mode: "plan" })
        const scoped = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.SPAWN_TASK,
            block: spawnBlock(),
            description: "spawn task",
            snapshot: snapshot({ settings }),
            run: async () => undefined,
        })
        const subagent = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.USE_SUBAGENT,
            block: block(DlineDefaultTool.USE_SUBAGENT, { task: "Investigate", context: "Read only" }),
            description: "use subagent",
            snapshot: snapshot({ settings }),
            run: async () => undefined,
        })
        const blanket = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.SPAWN_TASK,
            block: spawnBlock(),
            description: "spawn task",
            snapshot: snapshot({ settings, blanket: { approveAll: true } }),
            run: async () => undefined,
        })

        expect(scoped).toMatchObject({ outcome: "admitted", decision: { kind: "manual", scope: "subagent" } })
        expect(subagent).toMatchObject({ outcome: "admitted", decision: { kind: "automatic", scope: "subagent" } })
        expect(blanket).toMatchObject({ outcome: "admitted", decision: { kind: "automatic", scope: "subagent" } })
    })

    it("validates action-dependent browser parameters and corrected tool schemas", () => {
        const invalidBrowser = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.BROWSER,
            block: block(DlineDefaultTool.BROWSER, { action: "click" }),
            description: "click",
            snapshot: snapshot(),
            run: async () => undefined,
        })
        const validBatch = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.USE_SUBAGENTS,
            block: block(DlineDefaultTool.USE_SUBAGENTS, { subagents: "[]" }),
            description: "subagents",
            snapshot: snapshot(),
            run: async () => undefined,
        })
        const validTodo = prepareRegisteredToolAdmission({
            canonicalToolName: DlineDefaultTool.CHANGE_TODO_LIST,
            block: block(DlineDefaultTool.CHANGE_TODO_LIST, { new_plan: "# Plan\n- [ ] Item" }),
            description: "change todo",
            snapshot: snapshot(),
            run: async () => undefined,
        })

        expect(invalidBrowser).toMatchObject({ outcome: "rejected", rejection: { reason: "invalid_parameters" } })
        expect(validBatch.outcome).toBe("admitted")
        expect(validTodo.outcome).toBe("admitted")
        if (validTodo.outcome === "admitted") {
            expect(validTodo.presentation?.ask).toBe("change_todo_list")
            expect(JSON.parse(validTodo.presentation!.body).plan).toBe("# Plan\n- [ ] Item")
        }
    })
})

import { parseAssistantMessage } from "@core/assistant-message"
import { type ChecklistUpdateState, evaluateChecklistUpdate } from "@core/task/focus-chain/ChecklistUpdate"
import { parseFilesystemCall } from "@core/task/tools/filesystem/FilesystemCall"
import type { FilesystemOperationResult } from "@core/task/tools/filesystem/types"
import { DlineDefaultTool } from "@shared/tools"
import { describe, expect, it } from "vitest"
import {
    DISABLED_WEB_SEARCH_ROUTING_PLAN,
    HOSTED_WEB_SEARCH_ROUTING_PLAN,
    LOCAL_WEB_SEARCH_ROUTING_PLAN,
} from "../../__tests__/web-search-routing-fixtures"
import { SystemPromptGenerator } from "../../generators/SystemPromptGenerator"
import { ToolPromptGenerator } from "../../generators/ToolPromptGenerator"
import { PromptProfile } from "../../profiles/types"
import { formatResponse } from "../../responses"
import type { SystemPromptContext } from "../context"
import { assertPromptContent } from "./snapshot-content"

const CONNECTED_MCP_HUB = {
    getServers: () => [
        {
            uid: "matrix",
            name: "Matrix Server",
            config: "{}",
            status: "connected" as const,
            tools: [],
        },
    ],
}

const BASE_CONTEXT = {
    cwd: "/workspace/project",
    ide: "Test IDE",
    providerInfo: {
        providerId: "cline",
        model: { id: "matrix-model", info: { id: "matrix-model", capabilities: {} } },
        mode: "act",
    },
    supportsBrowserUse: true,
    browserSettings: { viewport: { width: 1280, height: 800 }, disableToolUse: false },
    mcpHub: CONNECTED_MCP_HUB,
    focusChainSettings: { enabled: true, remindClineInterval: 6 },
    skills: [{ name: "review", description: "Review code changes.", path: "/skills/review.md", source: "project" }],
    subagentsEnabled: true,
    clineWebToolsEnabled: true,
    webSearchRoutingPlan: LOCAL_WEB_SEARCH_ROUTING_PLAN,
    enableParallelToolCalling: true,
    yoloModeToggled: false,
    isCliEnvironment: false,
    isTesting: true,
} as unknown as SystemPromptContext

/** Extracts stable names from provider-native tool shapes. */
function toolNames(tools: ReturnType<ToolPromptGenerator["generate"]>): readonly string[] {
    return (tools ?? [])
        .map((tool) => {
            if ("function" in tool) return tool.function.name
            return "name" in tool ? tool.name : "[UNEXPECTED_TOOL_SHAPE]"
        })
        .filter((name): name is string => typeof name === "string")
}

/** Generates one explicit profile/transport matrix candidate. */
async function generate(profile: PromptProfile, transport: "native" | "xml", overrides: Partial<SystemPromptContext> = {}) {
    const context = {
        ...BASE_CONTEXT,
        ...overrides,
        promptProfile: profile,
        providerInfo: {
            ...BASE_CONTEXT.providerInfo,
            ...overrides.providerInfo,
        },
        enableNativeToolCalls: transport === "native",
    } as SystemPromptContext
    return new SystemPromptGenerator().generate(context)
}

/** Extracts the ACT MODE section so assertions cannot match the same wording elsewhere in the prompt. */
function actModeSection(result: Awaited<ReturnType<typeof generate>>): string {
    const start = result.systemPrompt.indexOf("## ACT MODE")
    const end = result.systemPrompt.indexOf("## PLAN MODE", start)
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    return result.systemPrompt.slice(start, end)
}

/** Reports whether one tool is exposed through the selected transport. */
function exposes(result: Awaited<ReturnType<typeof generate>>, transport: "native" | "xml", name: string): boolean {
    return transport === "native" ? toolNames(result.tools).includes(name) : result.systemPrompt.includes(`## ${name}`)
}

describe("Standard/Lite transport and capability behavior matrix", () => {
    it.each([
        [PromptProfile.Standard, "native"],
        [PromptProfile.Standard, "xml"],
        [PromptProfile.Lite, "native"],
        [PromptProfile.Lite, "xml"],
    ] as const)("preserves exact profile restrictions for %s/%s", async (profile, transport) => {
        const result = await generate(profile, transport)

        expect(result.profile).toBe(profile)
        expect(result.warnings).toEqual([])
        expect(exposes(result, transport, "read_file")).toBe(true)
        expect(exposes(result, transport, "preview")).toBe(profile === PromptProfile.Standard)
        expect(exposes(result, transport, "read_ui_preview")).toBe(false)
        expect(exposes(result, transport, "render_ui")).toBe(false)
        expect(exposes(result, transport, "execute_command")).toBe(true)
        expect(exposes(result, transport, "filesystem_operation")).toBe(profile === PromptProfile.Standard)
        expect(exposes(result, transport, "browser_action")).toBe(profile === PromptProfile.Standard)
        expect(exposes(result, transport, "use_mcp_tool")).toBe(profile === PromptProfile.Standard)
        expect(exposes(result, transport, "web_search")).toBe(profile === PromptProfile.Standard)
        expect(exposes(result, transport, "generate_explanation")).toBe(false)
        expect(exposes(result, transport, "make_plan")).toBe(true)
        expect(exposes(result, transport, "qna_respond")).toBe(true)
        expect(exposes(result, transport, "generate_report")).toBe(true)
    })

    it.each([PromptProfile.Standard, PromptProfile.Lite])("requires both follow-up fields on %s", async (profile) => {
        const native = await generate(profile, "native")
        const xml = await generate(profile, "xml")
        const ask = native.tools?.find((tool) => "function" in tool && tool.function.name === DlineDefaultTool.ASK)
        if (!ask || !("function" in ask)) throw new Error("Missing follow-up function")
        const required = ["question", "options"]
        expect(ask.function.parameters?.required).toEqual(required)
        const section = xml.systemPrompt.split("## ask_followup_question\n")[1]?.split("\nUsage:")[0]
        expect(Array.from(section.matchAll(/^- (\w+): \(required\)/gm), (match) => match[1])).toEqual(required)
    })

    it.each([
        [PromptProfile.Standard, true, true],
        [PromptProfile.Standard, false, false],
        [PromptProfile.Lite, true, false],
    ] as const)("gates execute_command progress for %s with tracking=%s", async (profile, enabled, exposesProgress) => {
        const settings = { focusChainSettings: { enabled, remindClineInterval: 6 } }
        const native = await generate(profile, "native", settings)
        const command = native.tools?.find((tool) => "function" in tool && tool.function.name === DlineDefaultTool.BASH)
        if (!command || !("function" in command)) throw new Error("Missing execute_command function")
        const schema = command.function.parameters
        expect(schema?.required).toEqual(["command", "requires_approval"])
        expect(Object.hasOwn(schema?.properties ?? {}, "task_progress")).toBe(exposesProgress)

        const { systemPrompt } = await generate(profile, "xml", settings)
        const section = systemPrompt.split("## execute_command\n")[1]?.split("\nUsage:")[0]
        expect(section).toMatch(/^- requires_approval: \(required\)/m)
        expect(/^- task_progress: \(optional\)/m.test(section)).toBe(exposesProgress)
        const calls = Array.from(systemPrompt.matchAll(/<execute_command>[\s\S]*?<\/execute_command>/g), ([xml]) => {
            const [call] = parseAssistantMessage(xml, {
                getOrCreateTsForBlock: () => 1,
                getOrCreateToolIdentityForBlock: () => ({ function_id: "command", dline_tid: "command" }),
            })
            if (call.type !== "tool_use" || call.partial) throw new Error("Invalid execute_command example")
            return call.params
        })
        // Lite only provides the empty parameter template, not the worked Standard example.
        expect(calls.length).toBeGreaterThan(0)
        const example = calls.find((params) => params.command && params.requires_approval)
        expect(Boolean(example)).toBe(profile === PromptProfile.Standard)
        expect(Boolean(example?.task_progress)).toBe(exposesProgress)
        if (exposesProgress) {
            expect(example?.synchronous).toBe("true")
            const empty = { checklist: null, currentItem: null, warnedSkip: false }
            expect(evaluateChecklistUpdate(empty, example?.task_progress ?? "").kind).toBe("accepted")
        }
    })

    it("applies the progress examples in sequence and keeps replacement behind approval", async () => {
        const { systemPrompt } = await generate(PromptProfile.Standard, "native")
        const examples = Array.from(systemPrompt.matchAll(/```markdown\n((?:[#-][^\n]*\n)+)```/g), (match) => match[1].trim())
        expect(examples).toHaveLength(5)
        let state: ChecklistUpdateState = { checklist: null, currentItem: null, warnedSkip: false }
        for (const report of examples.slice(0, 4)) {
            const decision = evaluateChecklistUpdate(state, report)
            if (decision.kind !== "accepted") throw new Error(decision.message)
            expect(decision.warnSkip).toBeUndefined()
            state = { ...state, checklist: decision.checklist, currentItem: decision.currentItem }
        }
        expect(state.checklist?.match(/^- \[x\]/gm)).toHaveLength(2)
        expect(state.currentItem).not.toBeNull()
        expect(evaluateChecklistUpdate(state, examples[4]).kind).toBe("rejected")
    })

    it("exposes the same filesystem call contract to native tools and the XML parser", async () => {
        const native = await generate(PromptProfile.Standard, "native")
        const xml = await generate(PromptProfile.Standard, "xml")
        const tool = native.tools?.find(
            (candidate) => "function" in candidate && candidate.function.name === "filesystem_operation",
        )
        if (!tool || !("function" in tool)) throw new Error("Missing filesystem_operation native function")
        const { description, parameters } = tool.function
        const { properties, required } = parameters as {
            properties: Record<string, { type: string; description: string; enum?: string[] }>
            required: string[]
        }
        expect(required).toEqual(["operation", "path", "access", "is_safe", "scope", "requires_approval"])
        expect(Object.keys(properties)).toEqual([
            "operation",
            "path",
            "destination_path",
            "entry_type",
            "recursive",
            "overwrite",
            "create_parents",
            "access",
            "is_safe",
            "scope",
            "requires_approval",
            "task_progress",
        ])
        expect(properties).toMatchObject({
            operation: { type: "string", enum: ["create", "delete", "copy", "move"] },
            entry_type: { type: "string", enum: ["file", "directory"] },
            access: { type: "string", enum: ["read", "write"] },
            scope: { type: "string", enum: ["workspace", "external"] },
            is_safe: { type: "boolean" },
            requires_approval: { type: "boolean" },
        })

        const section = xml.systemPrompt.match(
            /^## filesystem_operation\nDescription: (.+)\nParameters:\n([\s\S]*?)\nUsage:\n(<filesystem_operation>[\s\S]*?<\/filesystem_operation>)/m,
        )
        if (!section) throw new Error("Missing filesystem_operation XML documentation")
        const [documentation, xmlDescription, lines, example] = section
        assertPromptContent("filesystem_operation", documentation)
        expect(xmlDescription).toBe(description)
        const xmlParams = Array.from(lines.matchAll(/^- (\w+): \((required|optional)\) (.+)$/gm), ([, name, marker, text]) => [
            name,
            marker === "required",
            text,
        ])
        expect(xmlParams).toEqual(
            Object.entries(properties).map(([name, field]) => [name, required.includes(name), field.description]),
        )

        const args = {
            operation: "move",
            path: "fixtures/before.txt",
            destination_path: "fixtures/after.txt",
            entry_type: "file",
            recursive: false,
            overwrite: true,
            create_parents: false,
            access: "write",
            is_safe: false,
            scope: "workspace",
            requires_approval: true,
        }
        const xmlCall = example.replaceAll(/<(\w+)><\/\1>\n/g, (_, key: string) =>
            Object.hasOwn(args, key) ? `<${key}>${args[key as keyof typeof args]}</${key}>\n` : "",
        )
        const blocks = parseAssistantMessage(xmlCall, {
            getOrCreateTsForBlock: () => 1,
            getOrCreateToolIdentityForBlock: () => ({ function_id: "call-1", dline_tid: "block-1" }),
        })
        expect(blocks).toHaveLength(1)
        const [block] = blocks
        if (block?.type !== "tool_use") throw new Error("Filesystem example did not parse as a tool call")
        expect(block).toMatchObject({ name: "filesystem_operation", partial: false })
        const callFacts = {
            request: {
                operation: "move",
                path: "fixtures/before.txt",
                destinationPath: "fixtures/after.txt",
                entryType: "file",
                recursive: false,
                overwrite: true,
                createParents: false,
            },
            declaredScope: "workspace",
            isSafe: false,
            requiresApproval: true,
            destructive: true,
        }
        expect(parseFilesystemCall(args)).toEqual(callFacts)
        expect(parseFilesystemCall(block.params)).toEqual(callFacts)
        expect(parseFilesystemCall({ ...args, operation: "rename" })).toEqual({ invalid: "operation" })
    })

    it("preserves recorded filesystem effects and distinguishes terminal outcomes in tool responses", () => {
        const change = { path: "fixtures/after.txt", kind: "file", effect: "created" } as const
        const results = [
            { status: "completed", changes: [change] },
            { status: "error", code: "target_exists", path: change.path },
            { status: "cancelled", changes: [] },
            {
                status: "partial",
                changes: [change],
                failed: [{ path: "fixtures/before.txt", phase: "remove_source", code: "EBUSY" }],
                notExecuted: ["fixtures/remaining.txt"],
            },
        ] satisfies readonly FilesystemOperationResult[]
        for (const result of results) {
            const response = formatResponse.filesystemResult(result)
            expect(JSON.parse(response.slice(response.indexOf("{")))).toEqual(result)
        }
    })

    it.each(["act", "plan"] as const)("keeps make_plan available in %s mode", async (mode) => {
        const result = await generate(PromptProfile.Standard, "native", {
            providerInfo: { ...BASE_CONTEXT.providerInfo, mode },
        })

        expect(exposes(result, "native", "make_plan")).toBe(true)
    })

    it.each([
        [PromptProfile.Standard, "native"],
        [PromptProfile.Standard, "xml"],
        [PromptProfile.Lite, "native"],
        [PromptProfile.Lite, "xml"],
    ] as const)("offers working_respond and phase_report in both modes and never their former names for %s/%s", async (profile, transport) => {
        for (const mode of ["act", "plan"] as const) {
            const result = await generate(profile, transport, { providerInfo: { ...BASE_CONTEXT.providerInfo, mode } })

            expect(exposes(result, transport, DlineDefaultTool.WORKING_RESPOND), mode).toBe(true)
            expect(exposes(result, transport, DlineDefaultTool.PHASE_REPORT), mode).toBe(true)
            for (const formerName of [DlineDefaultTool.LEGACY_ACT_MODE_RESPOND, DlineDefaultTool.LEGACY_STATUS_UPDATE]) {
                expect(exposes(result, transport, formerName), mode).toBe(false)
                expect(result.systemPrompt, mode).not.toContain(formerName)
            }
        }
    })

    it.each(["native", "xml"] as const)("applies browser support and disable gates for Standard/%s", async (transport) => {
        const unsupported = await generate(PromptProfile.Standard, transport, { supportsBrowserUse: false })
        const disabled = await generate(PromptProfile.Standard, transport, {
            browserSettings: { viewport: { width: 1280, height: 800 }, disableToolUse: true },
        })

        expect(exposes(unsupported, transport, "browser_action")).toBe(false)
        expect(exposes(disabled, transport, "browser_action")).toBe(false)
    })

    it.each([
        "native",
        "xml",
    ] as const)("projects mutually exclusive local, hosted, and disabled web search for Standard/%s", async (transport) => {
        const local = await generate(PromptProfile.Standard, transport, {
            webSearchRoutingPlan: LOCAL_WEB_SEARCH_ROUTING_PLAN,
        })
        const hosted = await generate(PromptProfile.Standard, transport, {
            webSearchRoutingPlan: HOSTED_WEB_SEARCH_ROUTING_PLAN,
        })
        const disabled = await generate(PromptProfile.Standard, transport, {
            webSearchRoutingPlan: DISABLED_WEB_SEARCH_ROUTING_PLAN,
        })

        expect(exposes(local, transport, "web_fetch")).toBe(true)
        expect(exposes(local, transport, "web_search")).toBe(true)

        expect(exposes(hosted, transport, "web_fetch")).toBe(true)
        expect(exposes(hosted, transport, "web_search")).toBe(false)

        // Web Tools is one switch over both web tools, so turning it off for a
        // profile withdraws Web Fetch alongside Web Search.
        expect(exposes(disabled, transport, "web_fetch")).toBe(false)
        expect(exposes(disabled, transport, "web_search")).toBe(false)
    })

    it.each(["native", "xml"] as const)("does not leak hosted web search into Lite/%s", async (transport) => {
        const hosted = await generate(PromptProfile.Lite, transport, {
            webSearchRoutingPlan: HOSTED_WEB_SEARCH_ROUTING_PLAN,
        })

        expect(exposes(hosted, transport, "web_search")).toBe(false)
    })

    it.each(["native", "xml"] as const)("requires a connected enabled MCP server for Standard/%s", async (transport) => {
        const disconnected = await generate(PromptProfile.Standard, transport, {
            mcpHub: {
                getServers: () => [
                    {
                        uid: "offline",
                        name: "Offline Server",
                        config: "{}",
                        status: "disconnected" as const,
                        tools: [],
                    },
                ],
            } as unknown as SystemPromptContext["mcpHub"],
        })
        const disabled = await generate(PromptProfile.Standard, transport, {
            mcpHub: {
                getServers: () => [
                    {
                        uid: "disabled",
                        name: "Disabled Server",
                        config: "{}",
                        status: "connected" as const,
                        disabled: true,
                        tools: [],
                    },
                ],
            } as unknown as SystemPromptContext["mcpHub"],
        })

        expect(exposes(disconnected, transport, "use_mcp_tool")).toBe(false)
        expect(exposes(disabled, transport, "use_mcp_tool")).toBe(false)
    })

    it.each([
        "native",
        "xml",
    ] as const)("preserves focus, subagent, web, CLI, yolo, and parallel gates for Standard/%s", async (transport) => {
        const result = await generate(PromptProfile.Standard, transport, {
            focusChainSettings: { enabled: false, remindClineInterval: 0 },
            subagentsEnabled: false,
            clineWebToolsEnabled: false,
            webSearchRoutingPlan: DISABLED_WEB_SEARCH_ROUTING_PLAN,
            isCliEnvironment: true,
            yoloModeToggled: true,
            enableParallelToolCalling: false,
        })

        expect(exposes(result, transport, "change_todo_list")).toBe(false)
        expect(exposes(result, transport, "use_subagents")).toBe(false)
        expect(exposes(result, transport, "web_search")).toBe(false)
        expect(exposes(result, transport, "generate_explanation")).toBe(false)
        expect(exposes(result, transport, "ask_followup_question")).toBe(false)
    })

    it.each([
        [PromptProfile.Standard, "native"],
        [PromptProfile.Standard, "xml"],
    ] as const)("gates the complete focus contract for %s/%s", async (profile, transport) => {
        const enabled = await generate(profile, transport)
        const disabled = await generate(profile, transport, {
            focusChainSettings: { enabled: false, remindClineInterval: 0 },
        })

        expect(exposes(enabled, transport, "change_todo_list")).toBe(true)
        expect(exposes(disabled, transport, "change_todo_list")).toBe(false)
        for (const toolName of ["ask_followup_question", "make_plan", "qna_respond", "generate_report"]) {
            expect(exposes(enabled, transport, toolName)).toBe(true)
        }
    })

    it.each([
        [PromptProfile.Lite, "native"],
        [PromptProfile.Lite, "xml"],
    ] as const)("keeps the complete focus contract disabled for %s/%s", async (profile, transport) => {
        const result = await generate(profile, transport, {
            focusChainSettings: { enabled: true, remindClineInterval: 6 },
        })

        expect(exposes(result, transport, "change_todo_list")).toBe(false)
        expect(JSON.stringify(result.tools ?? [])).not.toContain("task_progress")
    })

    it.each(["native", "xml"] as const)("renders ACT MODE decision sources from Standard/%s capabilities", async (transport) => {
        const local = actModeSection(await generate(PromptProfile.Standard, transport))
        const hosted = actModeSection(
            await generate(PromptProfile.Standard, transport, { webSearchRoutingPlan: HOSTED_WEB_SEARCH_ROUTING_PLAN }),
        )
        const noWeb = actModeSection(
            await generate(PromptProfile.Standard, transport, {
                clineWebToolsEnabled: false,
                webSearchRoutingPlan: DISABLED_WEB_SEARCH_ROUTING_PLAN,
            }),
        )
        const noSubagents = actModeSection(await generate(PromptProfile.Standard, transport, { subagentsEnabled: false }))
        const subagentRun = (await generate(PromptProfile.Standard, transport, { isSubagentRun: true })).systemPrompt

        for (const section of [local, hosted, noWeb, noSubagents, subagentRun]) {
            expect(section).not.toMatch(/@ACT_[A-Z_]+@/)
        }
    })

    it.each(["native", "xml"] as const)("keeps subagent and web decision sources out of Lite/%s", async (transport) => {
        const section = actModeSection(
            await generate(PromptProfile.Lite, transport, { webSearchRoutingPlan: HOSTED_WEB_SEARCH_ROUTING_PLAN }),
        )

        expect(section).not.toMatch(/@ACT_[A-Z_]+@/)
    })
})

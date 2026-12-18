import { parseYamlFrontmatter } from "@core/context/instructions/user-instructions/frontmatter"
import type { SkillToggleState } from "@core/context/instructions/user-instructions/skills"
import {
    filterEnabledSkills,
    getAvailableSkills,
    parseRemoteSkillEntries,
} from "@core/context/instructions/user-instructions/skills"
import type { AgentBaseConfig } from "@core/task/tools/subagent/AgentConfigLoader"
import { DEFAULT_SUBAGENT_CONFIG } from "@core/task/tools/subagent/DefaultSubagentConfig"
import { sanitizeSubagentTools } from "@core/task/tools/subagent/subagent-tool-policy"
import type { McpServer } from "@shared/mcp"
import { nativeMcpToolName } from "@shared/mcp-native-name"
import type { GlobalInstructionsFile } from "@shared/remote-config/schema"
import type { SkillMetadata } from "@shared/skills"
import { hashStableJson } from "@shared/stable-json"
import { hashPromptContent } from "../system-prompt-cache/hash"
import { CapabilityFiles } from "./CapabilityFiles"
import type { CapabilitiesSnapshot, CapabilityEntry } from "./types"

export interface CapabilityToggleState extends SkillToggleState {
    readonly workflowToggles?: Record<string, boolean>
    readonly globalWorkflowToggles?: Record<string, boolean>
    readonly remoteWorkflowEntries?: readonly GlobalInstructionsFile[]
    readonly remoteWorkflowToggles?: Record<string, boolean>
    readonly subagentToggles?: Record<string, boolean>
    readonly globalSubagentToggles?: Record<string, boolean>
}

export interface CapabilityMcpHub {
    getServers(): McpServer[]
}

export interface CollectCapabilitiesInput extends CapabilityToggleState {
    readonly globalOnly?: boolean
    readonly cwd: string
    readonly mcpHub?: CapabilityMcpHub
}

export interface CapabilitySourceCollectionInput {
    readonly globalOnly?: boolean
    readonly cwd: string
    readonly remoteSkillEntries?: GlobalInstructionsFile[]
    readonly remoteWorkflowEntries?: readonly GlobalInstructionsFile[]
}

export interface SkillCapabilitySource {
    readonly alwaysEnabled?: boolean
    readonly skill: SkillMetadata
    readonly entry: CapabilityEntry
}

export interface WorkflowCapabilitySource {
    readonly firstLine?: string
    readonly source: "project" | "global" | "remote"
    readonly path: string
    readonly remoteName?: string
    readonly alwaysEnabled?: boolean
    readonly entry: CapabilityEntry
}

export interface SubagentCapabilitySource {
    readonly selections?: Pick<AgentBaseConfig, "profile" | "skills" | "rules" | "workflows" | "mcp">
    readonly source: "project" | "global" | "builtin"
    readonly path?: string
    readonly entry: CapabilityEntry
}

export interface CapabilitySourceSnapshot {
    readonly complete?: Readonly<Record<"skills" | "workflows" | "subagents", boolean>>
    readonly skills: readonly SkillCapabilitySource[]
    readonly workflows: readonly WorkflowCapabilitySource[]
    readonly subagents: readonly SubagentCapabilitySource[]
}

function normalizeDescription(description: string | undefined): string {
    return (description ?? "").replace(/\s+/g, " ").trim().slice(0, 240)
}

function stableEntries(entries: readonly CapabilityEntry[]): CapabilityEntry[] {
    const deduped = new Map<string, CapabilityEntry>()
    for (const entry of entries) {
        const name = entry.name.trim()
        if (!name || deduped.has(name)) continue
        deduped.set(name, {
            name,
            description: normalizeDescription(entry.description),
            ...(entry.contentHash === undefined ? {} : { contentHash: entry.contentHash }),
            ...(entry.nativeToolHash === undefined ? {} : { nativeToolHash: entry.nativeToolHash }),
            ...(entry.server === undefined ? {} : { server: entry.server }),
            ...(entry.tools === undefined ? {} : { tools: entry.tools }),
        })
    }
    return Array.from(deduped.values()).sort((left, right) => left.name.localeCompare(right.name))
}

function collectMcp(mcpHub: CapabilityMcpHub | undefined): CapabilityEntry[] {
    if (!mcpHub) return []
    return stableEntries(
        mcpHub
            .getServers()
            .filter((server) => server.status === "connected" && server.disabled !== true)
            .flatMap((server) =>
                (server.tools ?? []).map((tool) => ({
                    name: `${server.name}.${tool.name}`,
                    description: tool.description ?? "",
                    server: server.name,
                    contentHash: hashStableJson(tool.inputSchema ?? { type: "object", properties: {} }),
                    nativeToolHash: hashPromptContent(nativeMcpToolName(server.uid ?? server.name, tool.name)),
                })),
            ),
    )
}

function skillIdentity(skill: SkillMetadata): string {
    return `${skill.path}\u0000${skill.name}`
}

function remoteSkills(input: CapabilitySourceCollectionInput): SkillCapabilitySource[] {
    return parseRemoteSkillEntries(input.remoteSkillEntries ?? []).map(({ name, description, contents, alwaysEnabled }) => ({
        skill: { name, description, path: `remote:${name}`, source: "global" },
        alwaysEnabled,
        entry: { name, description, contentHash: hashPromptContent(parseYamlFrontmatter(contents).body.trim()) },
    }))
}

function isEnabledPath(
    filePath: string,
    source: "project" | "global",
    localToggles: Record<string, boolean> | undefined,
    globalToggles: Record<string, boolean> | undefined,
): boolean {
    const toggles = source === "global" ? globalToggles : localToggles
    return toggles?.[filePath] !== false
}

function remoteWorkflows(input: CapabilitySourceCollectionInput): WorkflowCapabilitySource[] {
    const entries: WorkflowCapabilitySource[] = []
    for (const workflow of input.remoteWorkflowEntries ?? []) {
        try {
            const { data } = parseYamlFrontmatter(workflow.contents)
            entries.push({
                source: "remote",
                path: `remote:${workflow.name}`,
                remoteName: workflow.name,
                alwaysEnabled: workflow.alwaysEnabled,
                entry: {
                    name: workflow.name,
                    description: typeof data.description === "string" ? data.description : "",
                    contentHash: hashPromptContent(workflow.contents),
                },
            })
        } catch {}
    }
    return entries
}

export async function collectCapabilitySources(
    input: CapabilitySourceCollectionInput,
    files = new CapabilityFiles(input.cwd, input.globalOnly),
): Promise<CapabilitySourceSnapshot> {
    const disk = await files.scan()
    return {
        complete: { skills: disk.skills.complete, workflows: disk.workflows.complete, subagents: disk.subagents.complete },
        skills: [
            ...remoteSkills(input),
            ...disk.skills.items.filter(({ skill }) => skill.source === "global"),
            ...disk.skills.items.filter(({ skill }) => skill.source === "project"),
        ],
        workflows: [...disk.workflows.items, ...remoteWorkflows(input)],
        subagents: [
            ...disk.subagents.items,
            {
                source: "builtin",
                entry: {
                    name: DEFAULT_SUBAGENT_CONFIG.name,
                    description: DEFAULT_SUBAGENT_CONFIG.description,
                    tools: sanitizeSubagentTools(DEFAULT_SUBAGENT_CONFIG.tools, { builtInDefault: true }),
                },
            },
        ],
    }
}

export function projectAvailableSkills(sources: CapabilitySourceSnapshot, input: SkillToggleState): SkillMetadata[] {
    return filterEnabledSkills(getAvailableSkills(sources.skills.map((source) => source.skill)), input)
}

export function projectCapabilities(sources: CapabilitySourceSnapshot, input: CollectCapabilitiesInput): CapabilitiesSnapshot {
    const enabledSkills = new Set(projectAvailableSkills(sources, input).map(skillIdentity))
    const workflows = sources.workflows.filter((source) => {
        if (source.source === "remote") {
            return (
                source.alwaysEnabled === true || input.remoteWorkflowToggles?.[source.remoteName ?? source.entry.name] !== false
            )
        }
        return isEnabledPath(source.path, source.source, input.workflowToggles, input.globalWorkflowToggles)
    })
    const subagents = sources.subagents.filter(
        (source) =>
            source.source === "builtin" ||
            (source.path !== undefined &&
                isEnabledPath(source.path, source.source, input.subagentToggles, input.globalSubagentToggles)),
    )
    return {
        mcp: collectMcp(input.mcpHub),
        skills: stableEntries(
            sources.skills.filter((source) => enabledSkills.has(skillIdentity(source.skill))).map((source) => source.entry),
        ),
        workflows: stableEntries(workflows.map((source) => source.entry)),
        subagents: stableEntries(subagents.map((source) => source.entry)),
    }
}

export async function collectCapabilities(input: CollectCapabilitiesInput): Promise<CapabilitiesSnapshot> {
    const sources = await collectCapabilitySources({
        cwd: input.cwd,
        remoteSkillEntries: input.remoteSkillEntries,
        remoteWorkflowEntries: input.remoteWorkflowEntries,
    })
    return projectCapabilities(sources, input)
}

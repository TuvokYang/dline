import fs from "node:fs/promises"
import path from "node:path"
import { parseYamlFrontmatter } from "@core/context/instructions/user-instructions/frontmatter"
import { parseSkillFile } from "@core/context/instructions/user-instructions/skills"
import {
    getSkillsDirectoriesForScan,
    getSubagentsScanDirectories,
    getWorkflowsScanDirectories,
    type SkillsScanDirectory,
} from "@core/storage/disk"
import { type CapabilityScanResult, incompleteScan, mergeScans } from "@core/storage/settings/capability-scan-result"
import { parseAgentConfigFromYaml } from "@core/task/tools/subagent/AgentConfigLoader"
import { isDefaultSubagentName } from "@core/task/tools/subagent/DefaultSubagentConfig"
import { sanitizeSubagentTools } from "@core/task/tools/subagent/subagent-tool-policy"
import { Logger } from "@shared/services/Logger"
import { hashPromptContent } from "../system-prompt-cache/hash"
import type { SkillCapabilitySource, SubagentCapabilitySource, WorkflowCapabilitySource } from "./CapabilitiesAggregator"

function contains(root: string, file: string) {
    const relative = path.relative(root, file)
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function absent(error: unknown) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
}

/** Keep membership and parsed entries separate: a changed file does not require listing its siblings. */
class DirectoryIndex<T> {
    private listing?: Promise<string[]>
    private readonly files = new Map<string, Promise<T | undefined>>()

    constructor(
        readonly root: SkillsScanDirectory,
        private readonly list: (directory: string) => Promise<string[]>,
        private readonly parse: (file: string, text: string, source: SkillsScanDirectory["source"]) => T,
        private readonly optional = false,
    ) {}

    invalidate(file: string, membership: boolean) {
        if (!contains(this.root.path, file) && !contains(file, this.root.path)) return
        if (membership) this.listing = undefined
        for (const key of this.files.keys()) {
            if (contains(file, key)) this.files.delete(key)
        }
    }

    async scan(): Promise<CapabilityScanResult<T>> {
        const listing = (this.listing ??= this.list(this.root.path).catch((error) => {
            if (absent(error)) return []
            throw error
        }))
        let paths: string[]
        try {
            paths = await listing
        } catch (error) {
            if (this.listing === listing) this.listing = undefined
            Logger.warn("[CapabilityFiles] Cannot enumerate directory", error)
            return incompleteScan([])
        }
        const items: T[] = []
        let complete = true
        for (const file of paths) {
            if (this.listing !== listing) return incompleteScan(items)
            let pending = this.files.get(file)
            if (!pending) {
                pending = fs.readFile(file, "utf8").then(
                    (text) => this.parse(file, text, this.root.source),
                    (error) => {
                        if (this.optional && absent(error)) return undefined
                        throw error
                    },
                )
                this.files.set(file, pending)
            }
            try {
                const item = await pending
                if (item) items.push(item)
            } catch (error) {
                if (this.files.get(file) === pending) this.files.delete(file)
                complete = false
                Logger.warn(`[CapabilityFiles] Cannot load ${file}`, error)
            }
        }
        return { items, complete }
    }
}

async function skillPaths(root: string) {
    const paths: string[] = []
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
        const directory = path.join(root, entry.name)
        if (entry.isDirectory() || (entry.isSymbolicLink() && (await fs.stat(directory)).isDirectory())) {
            paths.push(path.join(directory, "SKILL.md"))
        }
    }
    return paths
}

async function agentPaths(root: string) {
    return (await fs.readdir(root))
        .filter((name) => /\.ya?ml$/i.test(name))
        .sort((a, b) => a.localeCompare(b))
        .map((name) => path.join(root, name))
}

async function workflowPaths(root: string): Promise<string[]> {
    const entries = await fs.readdir(root, { withFileTypes: true })
    const paths: string[] = []
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const file = path.join(root, entry.name)
        if (entry.isDirectory()) paths.push(...(await workflowPaths(file)))
        else if (/\.mdx?$/i.test(entry.name)) paths.push(file)
    }
    return paths
}

function skillSource(file: string, text: string, source: SkillsScanDirectory["source"]): SkillCapabilitySource {
    const { skill, instructions } = parseSkillFile(file, text, source)
    return { skill, entry: { name: skill.name, description: skill.description, contentHash: hashPromptContent(instructions) } }
}

function workflowSource(file: string, text: string, source: SkillsScanDirectory["source"]): WorkflowCapabilitySource {
    const { data, body } = parseYamlFrontmatter(text)
    return {
        path: file,
        source,
        firstLine: body
            .trim()
            .split("\n", 1)[0]
            .trim()
            .replace(/^#+\s*/, "")
            .trim()
            .slice(0, 81),
        entry: {
            name: typeof data.name === "string" ? data.name : path.basename(file, path.extname(file)),
            description: typeof data.description === "string" ? data.description : "",
            contentHash: hashPromptContent(text),
        },
    }
}

function agentSource(file: string, text: string, source: SkillsScanDirectory["source"]): SubagentCapabilitySource {
    const config = parseAgentConfigFromYaml(text)
    return {
        path: file,
        source,
        selections: {
            profile: config.profile ?? undefined,
            skills: config.skills ?? [],
            rules: config.rules ?? [],
            workflows: config.workflows ?? [],
            mcp: config.mcp ?? [],
        },
        entry: {
            name: config.name,
            description: config.description,
            contentHash: hashPromptContent(text),
            tools: sanitizeSubagentTools(config.tools, {
                builtInDefault: isDefaultSubagentName(config.name),
                explicitlyNarrowed: config.toolsExplicitlyNarrowed === true,
            }),
        },
    }
}

/** Workspace-owned disk sources, independent of remote configuration and user preferences. */
export class CapabilityFiles {
    private readonly skills: DirectoryIndex<SkillCapabilitySource>[]
    private readonly workflows: DirectoryIndex<WorkflowCapabilitySource>[]
    private readonly subagents: DirectoryIndex<SubagentCapabilitySource>[]

    constructor(cwd: string, globalOnly = false) {
        const include = (root: SkillsScanDirectory) => !globalOnly || root.source === "global"
        this.skills = getSkillsDirectoriesForScan(cwd)
            .filter(include)
            .map((root) => new DirectoryIndex(root, skillPaths, skillSource, true))
        this.workflows = getWorkflowsScanDirectories(cwd)
            .filter(include)
            .map((root) => new DirectoryIndex(root, workflowPaths, workflowSource))
        this.subagents = getSubagentsScanDirectories(cwd)
            .filter(include)
            .map((root) => new DirectoryIndex(root, agentPaths, agentSource))
    }

    invalidate(file?: string, membership = true) {
        for (const index of [...this.skills, ...this.workflows, ...this.subagents]) {
            index.invalidate(file ?? index.root.path, membership)
        }
    }

    async scan() {
        const read = async <T>(indices: DirectoryIndex<T>[]) =>
            mergeScans(await Promise.all(indices.map((index) => index.scan())))
        const [skills, workflows, subagents] = await Promise.all([read(this.skills), read(this.workflows), read(this.subagents)])
        return { skills, workflows, subagents }
    }
}

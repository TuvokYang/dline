import { EventEmitter } from "node:events"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { getRuleSourceCache } from "@core/context/instructions/user-instructions/RuleSourceCache"
import type { Controller } from "@core/controller"
import { getAvailableSlashCommands } from "@core/controller/slash/getAvailableSlashCommands"
import { getWorkspaceCapabilityCatalogRegistry } from "@core/prompts/capabilities/WorkspaceCapabilityCatalog"
import { getWorkspacePromptInputWatcherRegistry } from "@core/prompts/system-prompt-cache/WorkspacePromptInputWatcherRegistry"
import { capabilityResourceId } from "@core/storage/settings/capability-resource-id"
import { createSessionFixture } from "@core/task/session/__fixtures__/active-task-session"
import { EmptyRequest } from "@shared/proto/dline/common"
import { ShellEnvironmentProfileRequest } from "@shared/proto/dline/file"
import { writeFileAtomic } from "@shared/storage/atomic-file"
import { createTaskCapabilityToggles, serializeTaskCapabilityToggles } from "@shared/TaskCapabilityToggles"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { watchPaths } from "@/services/file-watch/watchPaths"
import { CapabilityPanel } from "../CapabilityPanel"
import { getShellEnvironmentProfile } from "../getShellEnvironmentProfile"
import { refreshSkills } from "../refreshSkills"
import { refreshSubagents } from "../refreshSubagents"

const fixture = vi.hoisted(() => ({ root: "", global: "", watchers: new Map<string, EventEmitter>() }))

// Route named reads and the default export through the same counting spy without stubbing disk results.
vi.mock("node:fs/promises", async (original) => {
    const actual = await original<typeof import("node:fs/promises") & { default: typeof fs }>()
    return { ...actual, readFile: (...args: Parameters<typeof fs.readFile>) => actual.default.readFile(...args) }
})
vi.mock("@core/storage/disk", async (original) => {
    const disk = await original<typeof import("@core/storage/disk")>()
    const roots = (cwd: string, name: string) => [
        { source: "project", path: path.join(cwd, ".agents", name) },
        { source: "global", path: path.join(fixture.global, name) },
    ]
    return {
        ...disk,
        getDlineDocumentsPathSync: () => fixture.global,
        getDlineDocumentsPath: async () => fixture.global,
        ensureRulesDirectoryExists: async () => path.join(fixture.global, "rules"),
        getSkillsDirectoriesForScan: (cwd: string) => roots(cwd, "skills"),
        getSubagentsScanDirectories: (cwd: string) => roots(cwd, "subagents"),
        getWorkflowsScanDirectories: (cwd: string) => roots(cwd, "workflows"),
    }
})
vi.mock("@/hosts/host-provider", () => ({
    HostProvider: { workspace: { getWorkspacePaths: async () => ({ paths: [fixture.root] }) } },
}))
vi.mock("@/services/file-watch/watchPaths", () => ({
    watchPaths: vi.fn((paths: string[], options: { ignored?: (file: string) => boolean }) => {
        const events = Object.assign(new EventEmitter(), { close: async () => events.removeAllListeners() })
        for (const file of paths) fixture.watchers.set(file, events)
        const config = path.join(fixture.root, ".agents", "bashrc.yml")
        if (
            paths.includes(fixture.root) &&
            !options.ignored?.(config) &&
            options.ignored?.(path.join(fixture.root, "README.md"))
        ) {
            fixture.watchers.set(config, events)
        }
        queueMicrotask(() => events.emit("ready"))
        return events
    }),
}))

const catalog = getWorkspaceCapabilityCatalogRegistry()
let panel: CapabilityPanel
let controller: Controller
let overrides: Record<string, boolean>
let skill: string
let agent: string
let workflow: string
let shell: string

function markdown(name: string, description: string) {
    return `---\nname: ${name}\ndescription: ${description}\n---\nPrivate instructions for ${name}.\n`
}

beforeEach(async () => {
    fixture.root = await fs.mkdtemp(path.join(os.tmpdir(), "capability-panel-"))
    fixture.global = path.join(fixture.root, "global")
    const local = path.join(fixture.root, ".agents")
    skill = path.join(local, "skills", "check", "SKILL.md")
    agent = path.join(local, "subagents", "reviewer.yml")
    workflow = path.join(local, "workflows", "build.md")
    shell = path.join(local, "bashrc.yml")
    for (const file of [skill, workflow, agent]) await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(skill, markdown("check", "Check a file"))
    await fs.writeFile(workflow, markdown("build", "Build locally"))
    await fs.writeFile(agent, markdown("reviewer", "Review a change"))
    await fs.writeFile(shell, "version: 1\n# private shell text\n")
    overrides = {}
    const remote = {}
    controller = {
        stateManager: {
            getGlobalSettingsKey: () => undefined,
            getGlobalStateKey: () => undefined,
            getWorkspaceStateKey: () => undefined,
            getRemoteConfigSettings: () => remote,
            getScopedCapabilityToggles: (scope: string) => (scope === "workspace" ? overrides : {}),
        },
        getWorkspaceManager: () => ({ getPrimaryRoot: () => ({ path: fixture.root }) }),
        mcpHub: { getAllServersForOwner: () => [] },
        getMcpServersForOwner: () => [],
        postStateToWebview: vi.fn().mockResolvedValue(undefined),
    } as unknown as Controller
    panel = new CapabilityPanel(controller, [fixture.root])
    controller.capabilityPanel = panel
})

afterEach(async () => {
    await panel.dispose()
    await getWorkspacePromptInputWatcherRegistry().disposeAll()
    getRuleSourceCache().disposeAll()
    catalog.disposeAll()
    vi.restoreAllMocks()
    fixture.watchers.clear()
    await fs.rm(fixture.root, { recursive: true, force: true })
})

async function commands() {
    const response = await getAvailableSlashCommands(controller, EmptyRequest.create())
    return response.commands.filter((entry) => ["skill", "workflow"].includes(entry.section))
}

describe("workspace capability discovery across the panel, prompt and composer", () => {
    it("prepares all directories before opening the panel and shares file reads across consumers", async () => {
        const reads = vi.spyOn(fs, "readFile")
        const lists = vi.spyOn(fs, "readdir")
        const count = (file: string) => reads.mock.calls.filter(([name]) => name === file).length
        panel.start()
        const [sources, prompt] = await Promise.all([panel.readSources(), catalog.getCapabilities({ cwd: fixture.root })])
        const initial = panel.snapshot()
        expect(initial?.localSkills.map((item) => item.name)).toEqual(["check"])
        expect(initial?.localSubagents.map((item) => item.name)).toEqual(["reviewer"])
        expect(initial?.hooks?.workspaceHooks.map((workspace) => workspace.workspaceName)).toEqual([path.basename(fixture.root)])
        expect(initial?.candidates?.workflows.map((item) => item.name)).toEqual(["build"])
        expect(initial?.tools?.length).toBeGreaterThan(0)
        expect(JSON.stringify(initial)).not.toMatch(/Private instructions|private shell text/)
        expect(prompt.skills.map((item) => item.name)).toEqual(["check"])
        expect(sources?.complete).toEqual({ skills: true, workflows: true, subagents: true })
        const listed = lists.mock.calls.length
        expect((await commands()).map((item) => item.name)).toEqual(["build", "check"])
        await Promise.all([refreshSkills(controller), refreshSubagents(controller), commands()])
        const request = ShellEnvironmentProfileRequest.create({ workspacePath: fixture.root, profile: "default" })
        expect((await getShellEnvironmentProfile(controller, request)).sourceContent).toMatch(/private shell text/)
        expect(lists.mock.calls).toHaveLength(listed)
        expect([skill, agent, workflow, shell].map(count)).toEqual([1, 1, 1, 1])
        overrides[capabilityResourceId(skill)] = false
        expect(panel.snapshot()?.localSkills[0].enabled).toBe(false)
        expect((await commands()).map((item) => item.name)).toEqual(["build"])
        expect((await catalog.getCapabilities({ cwd: fixture.root, localSkillsToggles: { [skill]: false } })).skills).toEqual([])
        expect((await catalog.getCapabilities({ cwd: fixture.root })).skills).toHaveLength(1)
        expect(count(skill)).toBe(1)
    })

    it("updates only the changed file, handles additions and removals and keeps private shell data off state", async () => {
        panel.start()
        await panel.readSources()
        const watcher = fixture.watchers.get(fixture.root)!
        const reads = vi.spyOn(fs, "readFile")
        await fs.writeFile(skill, markdown("check", "Updated"))
        watcher.emit("change", skill)
        await panel.readSources()
        expect(panel.snapshot()?.localSkills[0].description).toBe("Updated")
        expect(reads.mock.calls.map(([name]) => name)).toEqual([skill])
        const added = path.join(path.dirname(workflow), "pack.md")
        await fs.writeFile(added, markdown("pack", "Package"))
        watcher.emit("add", added)
        expect((await commands()).map((item) => item.name)).toContain("pack")
        await fs.unlink(added)
        watcher.emit("unlink", added)
        expect((await commands()).map((item) => item.name)).not.toContain("pack")
        const request = ShellEnvironmentProfileRequest.create({ workspacePath: fixture.root, profile: "default" })
        await fs.writeFile(shell, "version: 1\n# change on disk\n")
        fixture.watchers.get(shell)!.emit("change", shell)
        await panel.readSources()
        expect(panel.snapshot()?.shellRevision).toBeGreaterThan(0)
        expect((await getShellEnvironmentProfile(controller, request)).sourceContent).toMatch(/change on disk/)
        expect(reads.mock.calls.map(([name]) => name)).toEqual([skill, added, shell])
    })

    it("refreshes the shell profile after first creation, atomic replacement and an external edit", async () => {
        await fs.rename(path.dirname(shell), path.join(fixture.root, "initial"))
        const real = await vi.importActual<typeof import("@/services/file-watch/watchPaths")>("@/services/file-watch/watchPaths")
        let ready!: Promise<void>
        // Use the same filesystem backend as a host that supplies no workspace tree events.
        vi.mocked(watchPaths).mockImplementationOnce((paths, options) => {
            const watcher = real.watchPaths(paths, options, { host: { roots: () => [], watchTree: vi.fn() } })
            ready = new Promise<void>((resolve) => watcher.once("ready", resolve))
            return watcher
        })
        panel.start()
        await panel.readSources()
        await ready
        // chokidar drops a directory event that arrives during the 1s readdir throttle of its initial scan.
        await new Promise((resolve) => setTimeout(resolve, 1_100))
        const request = ShellEnvironmentProfileRequest.create({ workspacePath: fixture.root, profile: "default" })
        const source = async () => (await getShellEnvironmentProfile(controller, request)).sourceContent
        expect(await source()).toBe("")
        await fs.mkdir(path.dirname(shell), { recursive: true })
        const first = "version: 1\n# initial\n"
        await writeFileAtomic(shell, first)
        await vi.waitFor(async () => expect(await source()).toBe(first), { timeout: 3000 })
        const revision = panel.snapshot()!.shellRevision
        await writeFileAtomic(shell, "version: 1\n# conda activate dline\n")
        const edited = "version: 1\n# conda activate base\n"
        await fs.writeFile(shell, edited)
        await vi.waitFor(async () => expect(await source()).toBe(edited), { timeout: 3000 })
        expect(panel.snapshot()!.shellRevision).toBeGreaterThan(revision)
    })

    it("retains task exclusions while adding newly discovered commands without rewriting the task", async () => {
        const taskCapabilityToggles = serializeTaskCapabilityToggles(
            createTaskCapabilityToggles({ localWorkflowToggles: { [workflow]: false }, localSkillsToggles: { [skill]: false } }),
        )
        const task = createSessionFixture({ owners: { settings: { taskCapabilityToggles } } })
        Object.assign(controller, { task })
        panel.start()
        await panel.readSources()
        expect(await commands()).toEqual([])
        const added = path.join(path.dirname(workflow), "inspect.md")
        await fs.writeFile(added, markdown("inspect", "Inspect"))
        fixture.watchers.get(fixture.root)!.emit("add", added)
        expect((await commands()).map((item) => item.name)).toEqual(["inspect"])
        expect(task.owners.settings.taskCapabilityToggles).toBe(taskCapabilityToggles)
        Object.assign(controller, { task: undefined })
        expect((await commands()).map((item) => item.name)).toEqual(["build", "inspect", "check"])
    })

    it("refreshes rule choices and hook membership without waiting for a tab or rescanning other inputs", async () => {
        const root = path.join(fixture.root, ".agents")
        const rule = path.join(root, "rules", "review.md")
        const hooks = path.join(root, "hooks")
        const hook = path.join(hooks, process.platform === "win32" ? "TaskStart.ps1" : "TaskStart")
        await fs.mkdir(path.dirname(rule), { recursive: true })
        await fs.mkdir(hooks, { recursive: true })
        await fs.writeFile(rule, markdown("review", "Review criteria"))
        panel.start()
        await panel.readSources()
        expect(panel.snapshot()?.candidates?.rules).toContainEqual(
            expect.objectContaining({ path: "review.md", description: "Review criteria" }),
        )
        const reads = vi.spyOn(fs, "readFile")
        await fs.writeFile(hook, "")
        fixture.watchers.get(hooks)!.emit("add", hook)
        await panel.readSources()
        expect(panel.snapshot()?.hooks?.workspaceHooks[0].hooks[0].name).toBe("TaskStart")
        await fs.writeFile(rule, markdown("review", "Changed criteria"))
        fixture.watchers.get(fixture.root)!.emit("change", rule)
        await panel.readSources()
        expect(panel.snapshot()?.candidates?.rules[0].description).toBe("Changed criteria")
        expect(reads.mock.calls.map(([name]) => name)).toEqual([rule])
        await fs.unlink(hook)
        fixture.watchers.get(hooks)!.emit("unlink", hook)
        await panel.readSources()
        expect(panel.snapshot()?.hooks?.workspaceHooks[0].hooks).toEqual([])
    })

    it("publishes the latest edit when two notifications arrive during discovery", async () => {
        panel.start()
        await panel.readSources()
        const watcher = fixture.watchers.get(fixture.root)!
        await fs.writeFile(skill, markdown("check", "Latest skill"))
        await fs.writeFile(workflow, markdown("build", "Latest workflow"))
        watcher.emit("change", skill)
        watcher.emit("change", workflow)
        await panel.readSources()
        expect(panel.snapshot()?.localSkills[0].description).toBe("Latest skill")
        expect((await commands()).find((item) => item.name === "build")?.description).toBe("Latest workflow")
        await panel.dispose()
        const revision = panel.snapshot()?.revision
        await fs.writeFile(skill, markdown("check", "Edited between sessions"))
        watcher.emit("change", skill)
        await panel.readSources()
        expect(panel.snapshot()?.revision).toBe(revision)
        panel = new CapabilityPanel(controller, [fixture.root])
        controller.capabilityPanel = panel
        panel.start()
        await panel.readSources()
        expect(panel.snapshot()?.localSkills[0].description).toBe("Edited between sessions")
    })

    it("does not treat an unreadable skill as authorization to prune preferences", async () => {
        overrides[capabilityResourceId(skill)] = false
        panel.start()
        await panel.readSources()
        const watcher = fixture.watchers.get(fixture.root)!
        await fs.writeFile(skill, "---\nname: check\n---\n")
        watcher.emit("change", skill)
        expect((await panel.readSources())?.complete?.skills).toBe(false)
        await refreshSkills(controller)
        await fs.writeFile(skill, markdown("check", "Recovered"))
        watcher.emit("change", skill)
        await panel.readSources()
        expect(panel.snapshot()?.localSkills[0]).toMatchObject({ description: "Recovered", enabled: false })
    })
})

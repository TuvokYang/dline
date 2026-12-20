import type { CapabilitySourceSnapshot } from "@core/prompts/capabilities/CapabilitiesAggregator"
import { getWorkspaceCapabilityCatalogRegistry } from "@core/prompts/capabilities/WorkspaceCapabilityCatalog"
import { capabilityResourceId } from "@core/storage/settings/capability-resource-id"
import { pruneCapabilityOrphans, resolveCapabilityToggles } from "@core/storage/settings/capability-toggle-store"
import { RefreshedSkills, RefreshedSubagents, SkillInfo, SubagentInfo } from "@shared/proto/dline/file"
import { HostProvider } from "@/hosts/host-provider"
import { getDesktopDir } from "@/utils/path"
import type { Controller } from "../index"
import { rememberDiscoveredToggles } from "./capability-discovery-cache"

export async function workspaceSources(controller: Controller) {
    const root =
        controller.getWorkspaceManager?.()?.getPrimaryRoot()?.path ??
        (await HostProvider.workspace.getWorkspacePaths({})).paths[0]
    const remote = controller.stateManager.getRemoteConfigSettings()
    return getWorkspaceCapabilityCatalogRegistry().getSourceSnapshot({
        cwd: root ?? getDesktopDir(),
        globalOnly: !root,
        remoteSkillEntries: remote.remoteGlobalSkills ?? [],
        remoteWorkflowEntries: remote.remoteGlobalWorkflows ?? [],
    })
}

type Kind = "skills" | "subagents" | "workflows"

function discovered(sources: CapabilitySourceSnapshot, kind: Kind, scope: "global" | "project") {
    if (kind === "skills") {
        return Object.fromEntries(
            sources.skills
                .filter(({ skill }) => skill.source === scope && !skill.path.startsWith("remote:"))
                .map(({ skill }) => [skill.path, true]),
        )
    }
    return Object.fromEntries(sources[kind].flatMap((item) => (item.source === scope && item.path ? [[item.path, true]] : [])))
}

/** Background preparation must not prune user preferences. */
export function indexSources(controller: Controller, sources: CapabilitySourceSnapshot, kind: Kind) {
    const global = discovered(sources, kind, "global")
    const local = discovered(sources, kind, "project")
    const complete = sources.complete?.[kind] === true
    rememberDiscoveredToggles(controller, kind, global, complete, "global")
    rememberDiscoveredToggles(controller, kind, local, complete)
    return { global, local, complete }
}

/** Only a complete disk inventory can authorize orphan cleanup. Include shadowed agents. */
export async function rememberSources(controller: Controller, sources: CapabilitySourceSnapshot, kind: "skills" | "subagents") {
    const { global, local, complete } = indexSources(controller, sources, kind)
    const ids = new Set([...Object.keys(global), ...Object.keys(local)].map((file) => capabilityResourceId(file)))
    await pruneCapabilityOrphans(controller.stateManager, kind, ids, complete)
}

function resolvePaths(controller: Controller, sources: CapabilitySourceSnapshot, kind: Kind) {
    return resolveCapabilityToggles(controller.stateManager, kind, {
        ...discovered(sources, kind, "global"),
        ...discovered(sources, kind, "project"),
    })
}

export function presentSkills(controller: Controller, sources: CapabilitySourceSnapshot): RefreshedSkills {
    const toggles = resolvePaths(controller, sources, "skills")
    const remote = controller.stateManager.getGlobalStateKey("remoteSkillsToggles") ?? {}
    const result = RefreshedSkills.create()
    for (const { skill, alwaysEnabled } of sources.skills) {
        const { name, path, description } = skill
        const enabled = path.startsWith("remote:") ? alwaysEnabled || remote[name] !== false : toggles[path] !== false
        const rows = skill.source === "global" ? result.globalSkills : result.localSkills
        rows.push(SkillInfo.create({ name, path, description, enabled, alwaysEnabled }))
    }
    return result
}

export function presentSubagents(controller: Controller, sources: CapabilitySourceSnapshot): RefreshedSubagents {
    const toggles = resolvePaths(controller, sources, "subagents")
    const localNames = new Set(sources.subagents.filter((agent) => agent.source === "project").map((agent) => agent.entry.name))
    const result = RefreshedSubagents.create()
    for (const { source, path, entry, selections } of sources.subagents) {
        if (!path || source === "builtin" || (source === "global" && localNames.has(entry.name))) continue
        const rows = source === "global" ? result.globalSubagents : result.localSubagents
        rows.push(
            SubagentInfo.create({
                name: entry.name,
                description: entry.description,
                path,
                enabled: toggles[path] !== false,
                tools: [...(entry.tools ?? [])],
                skills: selections?.skills ?? [],
                rules: selections?.rules ?? [],
                workflows: selections?.workflows ?? [],
                profile: selections?.profile ?? undefined,
                mcp: selections?.mcp ?? [],
            }),
        )
    }
    return result
}

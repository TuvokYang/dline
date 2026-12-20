import type { RefreshedSkills } from "@shared/proto/dline/file"
import type { Controller } from ".."
import { presentSkills, rememberSources, workspaceSources } from "./capability-sources"

/** Compatibility RPC: disk discovery belongs to the workspace, preferences to the caller. */
export async function refreshSkills(controller: Controller): Promise<RefreshedSkills> {
    const { sources } = await workspaceSources(controller)
    await rememberSources(controller, sources, "skills")
    return presentSkills(controller, sources)
}

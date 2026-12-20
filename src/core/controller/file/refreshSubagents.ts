import type { RefreshedSubagents } from "@shared/proto/dline/file"
import type { Controller } from ".."
import { presentSubagents, rememberSources, workspaceSources } from "./capability-sources"

/** A preference change must not trigger another traversal of the YAML directories. */
export async function refreshSubagents(controller: Controller): Promise<RefreshedSubagents> {
    const { sources } = await workspaceSources(controller)
    await rememberSources(controller, sources, "subagents")
    return presentSubagents(controller, sources)
}

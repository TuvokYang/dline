import { arePathsEqual, getWorkspacePath } from "@utils/path"
import { HostProvider } from "@/hosts/host-provider"

/**
 * Resolve the workspace root a worktree request targets.
 *
 * A named root must be one of the workspace folders the host publishes; an unnamed
 * request keeps resolving the active workspace the way the original actions did.
 */
export async function resolveWorktreeRoot(requestedRoot?: string): Promise<string | undefined> {
    const requested = requestedRoot?.trim()
    if (!requested) return (await getWorkspacePath()) || undefined
    const workspacePaths = (await HostProvider.workspace.getWorkspacePaths({})).paths
    return workspacePaths.find((root) => arePathsEqual(root, requested))
}

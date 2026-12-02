import { readFile } from "node:fs/promises"
import path from "node:path"
import { describe, expect, it } from "vitest"

const controllerSourcePath = path.resolve("src/core/controller/index.ts")
const oauthSourcePath = path.resolve("src/integrations/openai-codex/oauth.ts")
const coordinatorSourcePath = path.resolve("src/core/account-usage/AccountUsageCoordinator.ts")
const workspaceServiceSourcePath = path.resolve("src/core/account-usage/WorkspaceAccountUsageService.ts")

function extractMethod(source: string, startMarker: string, endMarker: string): string {
    const start = source.indexOf(startMarker)
    const end = source.indexOf(endMarker, start)
    if (start < 0 || end < 0) throw new Error(`Unable to locate runtime boundary: ${startMarker}`)
    return source.slice(start, end)
}

describe("OpenAI Codex Profile runtime invalidation architecture", () => {
    it("publishes only committed Profile credential mutations with a monotonic revision", async () => {
        const source = await readFile(oauthSourcePath, "utf8")

        expect(source).toContain("subscribeToRuntimeMutations(")
        expect(source).toContain("getRuntimeRevision(profileId: string)")
        expect(source).toContain("publishRuntimeMutation(profileId")
        expect(source).toContain("await this.sessions.saveCredential(profileId, credentials)")
        expect(source).toContain("await this.sessions.clearCredential(profileId)")
    })

    it("targets only the active Profile and rebuilds its handler while workspace usage invalidates once", async () => {
        const [controllerSource, serviceSource] = await Promise.all([
            readFile(controllerSourcePath, "utf8"),
            readFile(workspaceServiceSourcePath, "utf8"),
        ])
        const method = extractMethod(
            controllerSource,
            "private async handleOpenAiCodexRuntimeMutation(",
            "/** Subscribe this controller",
        )

        expect(controllerSource).toContain("openAiCodexRuntimeMutationDispose")
        expect(controllerSource).toContain("openAiCodexOAuthManager.subscribeToRuntimeMutations")
        expect(controllerSource).toContain("this.openAiCodexRuntimeMutationDispose?.()")
        expect(method).toContain("selectedProfile.profile.id !== event.profileId")
        expect(method).toContain("this.restartAccountUsagePolling()")
        expect(method).toContain("await this.task?.owners.api.rebuild({ abortPrevious: true })")

        expect(serviceSource).toContain("openAiCodexOAuthManager.subscribeToRuntimeMutations")
        expect(serviceSource).toContain("this.invalidateProfile(event.profileId)")
        expect(serviceSource).toContain("this.coordinator.deleteByPrefix(`${" + "normalizedId}:`)")
    })

    it("aborts an in-flight usage handler in the shared workspace service and supports target cache eviction", async () => {
        const [serviceSource, coordinatorSource] = await Promise.all([
            readFile(workspaceServiceSourcePath, "utf8"),
            readFile(coordinatorSourcePath, "utf8"),
        ])

        expect(serviceSource).toContain("activeHandler: WorkspaceAccountUsageHandler | undefined")
        expect(serviceSource).toContain("slot.activeHandler?.abort?.()")
        expect(coordinatorSource).toContain("deleteByPrefix(prefix: string)")
    })
})

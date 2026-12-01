import fs from "fs/promises"
import os from "os"
import path from "path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const subscribeMock = vi.fn()
const disposeMock = vi.fn(async () => undefined)

vi.mock("@core/prompts/system-prompt-cache/WorkspacePromptInputWatcherRegistry", () => ({
    getWorkspacePromptInputWatcherRegistry: () => ({
        subscribe: subscribeMock,
    }),
}))

vi.mock("@core/prompts/capabilities/WorkspaceCapabilityCatalog", () => ({
    getWorkspaceCapabilityCatalogRegistry: () => ({
        subscribe: () => ({ dispose: () => undefined }),
        invalidateWorkspace: vi.fn(),
    }),
}))

vi.mock("@core/prompts/system-prompt-cache/SystemPromptCacheService", () => ({
    SystemPromptCacheService: class {
        getPromptFreshness() {
            return undefined
        }
        getLastTools() {
            return undefined
        }
    },
}))

vi.mock("@core/prompts/system-prompt-cache/PromptFreshnessInvalidationCoordinator", () => ({
    PromptFreshnessInvalidationCoordinator: class {
        invalidate = vi.fn()
        flush = vi.fn(async () => undefined)
        dispose = vi.fn()
    },
}))

vi.mock("@core/storage/disk", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@core/storage/disk")>()
    return {
        ...actual,
        ensureRulesDirectoryExists: async () => path.join(os.tmpdir(), "global-rules"),
    }
})

vi.mock("@core/ignore/IgnoreController", () => ({}))

const { TaskPromptLifecycle } = await import("../TaskPromptLifecycle")
const { getRuleSourceCache } = await import("@core/context/instructions/user-instructions/RuleSourceCache")

type InvalidateRequest = { invalidate: (change: { absolutePath: string; event: string; kind: string }) => void }

async function createLifecycle(): Promise<{
    lifecycle: InstanceType<typeof TaskPromptLifecycle>
    request: InvalidateRequest
}> {
    let request: InvalidateRequest | undefined
    subscribeMock.mockImplementation(async (candidate: unknown) => {
        request = candidate as InvalidateRequest
        return {
            ready: Promise.resolve(),
            trackExact: async () => undefined,
            untrackExact: async () => undefined,
            dispose: disposeMock,
        }
    })
    const lifecycle = new TaskPromptLifecycle({
        taskId: "task-1",
        cwd: path.resolve("/workspace"),
        ignoreController: { shouldIgnoreDirectory: () => false } as never,
        buildPromptContext: async () => ({}) as never,
        publishState: async () => undefined,
    })
    lifecycle.start()
    await vi.waitFor(() => expect(request).toBeDefined())
    return { lifecycle, request: request as InvalidateRequest }
}

describe("TaskPromptLifecycle rule invalidation", () => {
    let tmp: string
    let ruleFile: string

    beforeEach(async () => {
        subscribeMock.mockReset()
        disposeMock.mockClear()
        tmp = await fs.mkdtemp(path.join(os.tmpdir(), "task-prompt-lifecycle-"))
        ruleFile = path.join(tmp, "rule.md")
        await fs.writeFile(ruleFile, "cached body", "utf8")
    })

    afterEach(async () => {
        getRuleSourceCache().disposeAll()
        await fs.rm(tmp, { recursive: true, force: true })
    })

    it("drops the changed rule from the shared content cache", async () => {
        const cache = getRuleSourceCache()
        await cache.readRuleFile(ruleFile)
        expect(cache.getMetrics().files).to.equal(1)

        const { lifecycle, request } = await createLifecycle()

        request.invalidate({ absolutePath: ruleFile, event: "change", kind: "rule" })
        expect(cache.getMetrics().files).to.equal(0)
        await lifecycle.dispose()
    })

    it("leaves unrelated rule snapshots cached", async () => {
        const otherFile = path.join(tmp, "other.md")
        await fs.writeFile(otherFile, "other body", "utf8")
        const cache = getRuleSourceCache()
        await cache.readRuleFile(ruleFile)
        await cache.readRuleFile(otherFile)
        expect(cache.getMetrics().files).to.equal(2)

        const { lifecycle, request } = await createLifecycle()

        request.invalidate({ absolutePath: ruleFile, event: "change", kind: "rule" })
        expect(cache.getMetrics().files).to.equal(1)
        await lifecycle.dispose()
    })
})

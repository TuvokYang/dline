import { describe, expect, it, vi } from "vitest"
import { McpVariableResolver } from "../variables/McpVariableResolver"

const config = { env: { TOKEN: "${env:TEST_MCP_TOKEN}" } }

function owner(serverName: string) {
    return { source: "settings" as const, serverName }
}

function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((complete) => {
        resolve = complete
    })
    return { promise, resolve }
}

describe("MCP variable prompts during connection", () => {
    it("does not ask for a queued variable once its server is disabled", async () => {
        const firstAnswer = deferred<string>()
        const firstStarted = deferred<void>()
        const prompt = vi.fn(({ serverLabel }: { serverLabel: string }) => {
            if (serverLabel === "first") {
                firstStarted.resolve()
                return firstAnswer.promise
            }
            return Promise.resolve("unexpected")
        })
        const save = vi.fn(async () => {})
        const resolver = new McpVariableResolver({ store: { read: () => undefined, save }, prompt, environment: () => undefined })
        const first = resolver.resolve(owner("first"), "first", config)
        await firstStarted.promise
        let enabled = true
        const queued = resolver.resolve(owner("disabled"), "disabled", config, () => enabled)
        enabled = false
        firstAnswer.resolve("first-token")

        await expect(first).resolves.toEqual({ kind: "resolved", config: { env: { TOKEN: "first-token" } } })
        await expect(queued).resolves.toEqual({ kind: "missing", variable: "TEST_MCP_TOKEN" })
        expect(prompt.mock.calls.map(([request]) => request.serverLabel)).toEqual(["first"])
        expect(save).toHaveBeenCalledExactlyOnceWith(owner("first"), "TEST_MCP_TOKEN", "first-token")
    })

    it("does not store input returned after the server was disabled", async () => {
        const answer = deferred<string>()
        const started = deferred<void>()
        const save = vi.fn(async () => {})
        const resolver = new McpVariableResolver({
            store: { read: () => undefined, save },
            prompt: () => {
                started.resolve()
                return answer.promise
            },
            environment: () => undefined,
        })
        let enabled = true
        const pending = resolver.resolve(owner("active"), "active", config, () => enabled)
        await started.promise
        enabled = false
        answer.resolve("late-value")

        await expect(pending).resolves.toEqual({ kind: "missing", variable: "TEST_MCP_TOKEN" })
        expect(save).not.toHaveBeenCalled()
    })
})

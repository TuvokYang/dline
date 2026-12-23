import { mockFetchForTesting } from "@shared/net"
import { ApiProfile } from "@shared/proto/dline/profile"
import fsPromises from "fs/promises"
import os from "os"
import path from "path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ModelRegistry } from "../../ModelRegistry"
import { discoverProviderModels } from "../model-refresh"

const mocks = vi.hoisted(() => ({
    profiles: [] as ApiProfile[],
    keys: new Map<string, string>(),
}))

vi.mock("@core/controller/file/getApiProfiles", () => ({
    findEnabledProfiles: (provider: string) =>
        mocks.profiles.filter((profile) => profile.provider === provider && profile.enabled !== false),
}))

vi.mock("@core/storage/secrets", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@core/storage/secrets")>()
    return {
        ...actual,
        getApiKey: (profileId: string) => mocks.keys.get(profileId) ?? "",
    }
})

describe("saved credentials for catalog discovery", () => {
    let cacheHome: string
    let previousHomeDir: string | undefined

    beforeEach(async () => {
        mocks.profiles = []
        mocks.keys.clear()
        ;(ModelRegistry as unknown as { instance?: ModelRegistry }).instance = undefined
        previousHomeDir = process.env.DLINE_HOME_DIR
        cacheHome = await fsPromises.mkdtemp(path.join(os.tmpdir(), "dline-model-credentials-"))
        process.env.DLINE_HOME_DIR = cacheHome
    })

    afterEach(async () => {
        vi.restoreAllMocks()
        if (previousHomeDir === undefined) delete process.env.DLINE_HOME_DIR
        else process.env.DLINE_HOME_DIR = previousHomeDir
        await fsPromises.rm(cacheHome, { recursive: true, force: true }).catch(() => undefined)
    })

    it("uses the saved profile that selects the requested regional catalog", async () => {
        mocks.profiles = [
            ApiProfile.create({
                id: "intl-profile",
                provider: "moonshot",
                enabled: true,
                moonshot: { moonshotApiLine: "international" },
            }),
            ApiProfile.create({
                id: "cn-profile",
                provider: "moonshot",
                enabled: true,
                moonshot: { moonshotApiLine: "china" },
            }),
        ]
        mocks.keys.set("intl-profile", "intl-key")
        mocks.keys.set("cn-profile", "cn-key")
        const requests: Array<{ url: string; authorization: string | null }> = []

        await mockFetchForTesting(
            async (input, init) => {
                requests.push({
                    url: String(input),
                    authorization: new Headers(init?.headers).get("authorization"),
                })
                return Response.json({
                    object: "list",
                    data: [{ id: "kimi-k3.1-pro", object: "model", owned_by: "moonshot" }],
                })
            },
            async () => {
                const international = await discoverProviderModels("moonshot", undefined, {
                    persist: false,
                    forceRefresh: true,
                    throwOnError: true,
                })
                const mainland = await discoverProviderModels("moonshot-cn", undefined, {
                    persist: false,
                    forceRefresh: true,
                    throwOnError: true,
                })
                expect(Object.keys(international)).to.deep.equal(["kimi-k3.1-pro"])
                expect(Object.keys(mainland)).to.deep.equal(["kimi-k3.1-pro"])
            },
        )

        expect(requests).to.deep.equal([
            { url: "https://api.moonshot.ai/v1/models", authorization: "Bearer intl-key" },
            { url: "https://api.moonshot.cn/v1/models", authorization: "Bearer cn-key" },
        ])
    })
})

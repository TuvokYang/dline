import { buildApiHandlerFromProfile } from "@core/api"
import { normalizeApiProfile, serializeApiProfilesForStorage } from "@core/controller/file/getApiProfiles"
import { createRequestApiScope } from "@core/task/RequestApiScope"
import { ApiFormat, ServerTool } from "@shared/proto/dline/models/metadata"
import { ApiProfile } from "@shared/proto/dline/profile"
import { OpenAiProviderConfig } from "@shared/proto/dline/provider/openai"
import { withSearchChoice } from "@shared/providers/model-web-search"
import { afterEach, describe, expect, it, vi } from "vitest"
import { isNativeToolCallingConfig } from "@/utils/model-utils"
import { OpenAiHandler } from "../openai"
import { OpenRouterHandler } from "../openrouter"

afterEach(() => vi.restoreAllMocks())

describe("provider tool protocols", () => {
    it.each(["openai", "openrouter"])("%s enables parallel Chat calls only when sending client tools", async (provider) => {
        const create = vi.fn().mockResolvedValue({ [Symbol.asyncIterator]: async function* () {} })
        const prototype = provider === "openai" ? OpenAiHandler.prototype : OpenRouterHandler.prototype
        vi.spyOn(prototype as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
            chat: { completions: { create } },
        })
        const modelId = "fixture/chat"
        const profile = ApiProfile.create({ provider, modelId, modelInfo: { id: modelId, apiFormats: [ApiFormat.OPENAI_CHAT] } })
        const handler = buildApiHandlerFromProfile({}, "act", profile)
        const tool = { type: "function" as const, function: { name: "read_file", parameters: { type: "object" } } }
        for (const tools of [[tool], []]) {
            for await (const _chunk of handler.createMessage("sys", [{ role: "user", content: "test" }], tools)) {
                // Only capture the outgoing SDK payload.
            }
        }
        expect(create.mock.calls[0][0]).toMatchObject({ tools: [tool], parallel_tool_calls: true })
        expect(create.mock.calls[1][0]).not.toHaveProperty("parallel_tool_calls")
    })

    it.each([
        ["anthropic", undefined, ApiFormat.ANTHROPIC_CHAT, true],
        ["anthropic", false, ApiFormat.ANTHROPIC_CHAT, false],
        ["openai", undefined, ApiFormat.OPENAI_RESPONSES, true],
        ["openai", false, ApiFormat.OPENAI_RESPONSES, false],
        ["openai", undefined, ApiFormat.OPENAI_CHAT, false],
        ["azure-openai", undefined, ApiFormat.OPENAI_RESPONSES, true],
        ["azure-openai", undefined, ApiFormat.OPENAI_CHAT, false],
        ["opencode", undefined, ApiFormat.ANTHROPIC_CHAT, true],
        ["opencode", false, ApiFormat.OPENAI_RESPONSES, false],
        ["openrouter", undefined, ApiFormat.OPENAI_CHAT, false],
        ["openrouter", true, ApiFormat.OPENAI_CHAT, true],
    ] as const)("%s declared=%s format=%s native=%s", (provider, supportsTools, format, expected) => {
        const modelId = "vendor/deepseek-example"
        const profile = ApiProfile.create({
            provider,
            modelId,
            modelInfo: {
                id: modelId,
                apiFormats: provider === "openrouter" ? [ApiFormat.OPENAI_RESPONSES] : undefined,
                capabilities: { supportsTools },
            },
            ...(provider === "openai" ? { openai: { apiFormat: format } } : {}),
            ...(provider === "azure-openai" ? { azureOpenai: { apiFormat: format } } : {}),
            ...(provider === "opencode" ? { opencode: { apiFormat: format, mode: 2 } } : {}),
        })
        const handler = buildApiHandlerFromProfile({}, "act", profile)
        const scope = createRequestApiScope(handler, "act", undefined, false, undefined, false, isNativeToolCallingConfig)
        expect(scope.selectedApiFormat).toBe(format)
        expect(isNativeToolCallingConfig(scope.providerInfo)).toBe(expected)
    })
})

describe("model-scoped hosted Search requests", () => {
    it.each([
        { format: ApiFormat.OPENAI_RESPONSES, enabled: true, native: true, disabled: false, choose: true, hosted: true },
        { format: ApiFormat.OPENAI_CHAT, enabled: true, native: true, disabled: false, choose: true, hosted: false },
        { format: ApiFormat.OPENAI_RESPONSES, enabled: false, native: true, disabled: false, choose: true, hosted: false },
        { format: ApiFormat.OPENAI_RESPONSES, enabled: true, native: false, disabled: false, choose: true, hosted: false },
        { format: ApiFormat.OPENAI_RESPONSES, enabled: true, native: true, disabled: true, choose: true, hosted: false },
        { format: ApiFormat.OPENAI_RESPONSES, enabled: true, native: true, disabled: false, choose: false, hosted: false },
    ])("preserves protocol and switch boundaries: %j", async ({ format, enabled, native, disabled, choose, hosted }) => {
        const profile = normalizeApiProfile(
            ApiProfile.create({
                id: "manual-search",
                provider: "openai",
                modelId: "opaque-search-endpoint",
                modelInfo: choose ? withSearchChoice("opaque-search-endpoint", undefined) : undefined,
                openai: {
                    apiFormat: format,
                    capabilities: { supportsTools: native },
                },
            }),
        )
        profile.openai = OpenAiProviderConfig.create({
            ...profile.openai,
            disabledServerTools: disabled ? [ServerTool.WEB_SEARCH] : [],
        })
        const restored = normalizeApiProfile(serializeApiProfilesForStorage([profile])[0])
        const create = vi.fn().mockResolvedValue({ [Symbol.asyncIterator]: async function* () {} })
        vi.spyOn(OpenAiHandler.prototype as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
            responses: { create },
            chat: { completions: { create } },
        })
        const handler = buildApiHandlerFromProfile({}, "act", restored)
        const scope = createRequestApiScope(handler, "act", undefined, enabled, undefined, false, isNativeToolCallingConfig)
        expect(scope.webSearchRoutingPlan.serverTools).toEqual(hosted ? [ServerTool.WEB_SEARCH] : [])
        for await (const _chunk of handler.createMessage("system", [{ role: "user", content: "hello" }], undefined, {
            serverTools: [...scope.webSearchRoutingPlan.serverTools],
        })) {
            // Consume the real request builder without network traffic.
        }
        expect(create).toHaveBeenCalledTimes(1)
        const body = create.mock.calls[0][0]
        expect((body.tools ?? []).filter((tool: { type: string }) => tool.type === "web_search")).toEqual(
            hosted ? [{ type: "web_search" }] : [],
        )
    })
})

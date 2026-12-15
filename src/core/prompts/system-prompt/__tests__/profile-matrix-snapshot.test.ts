import { join } from "node:path"
import { GPT_IMAGE_2_MODEL_ID } from "@shared/image-generation"
import { afterAll, describe, expect, it } from "vitest"
import { LOCAL_WEB_SEARCH_ROUTING_PLAN } from "../../__tests__/web-search-routing-fixtures"
import { SystemPromptGenerator } from "../../generators/SystemPromptGenerator"
import type { PromptProfile } from "../../profiles/types"
import type { SystemPromptContext } from "../context"
import {
    PROFILE_SNAPSHOT_CASES,
    profileSnapshotName,
    SNAPSHOT_PROFILES,
    SNAPSHOT_TRANSPORTS,
    type SnapshotTransport,
} from "./profile-snapshot-cases"
import { checkSnapshot, checkSnapshotSet } from "./snapshot-files"

const snapshotDir = join(__dirname, "__snapshots__", "profiles")
const baseContext = {
    cwd: "/workspace/project",
    ide: "Test IDE",
    providerInfo: {
        providerId: "cline",
        model: { id: "explicit-profile-snapshot", info: { id: "explicit-profile-snapshot", capabilities: {} } },
        mode: "act",
    },
    supportsBrowserUse: true,
    browserSettings: { viewport: { width: 1280, height: 800 }, disableToolUse: false },
    mcpHub: {
        getServers: () => [
            {
                uid: "snapshot-mcp",
                name: "Snapshot MCP",
                config: "{}",
                status: "connected" as const,
                tools: [
                    {
                        name: "echo",
                        description: "Returns the complete provided text.",
                        inputSchema: {
                            type: "object",
                            properties: { text: { type: "string" } },
                            required: ["text"],
                        },
                    },
                ],
            },
        ],
    },
    skills: [
        { name: "review", description: "Review complete Prompt differences.", path: "/skills/review.md", source: "project" },
    ],
    focusChainSettings: { enabled: true, remindClineInterval: 6 },
    globalClineRulesFileInstructions: "Global project rules.",
    localClineRulesFileInstructions: "Local Dline rules.",
    localCursorRulesFileInstructions: "Local Cursor rules.",
    localAgentsRulesFileInstructions: "Local agent rules.",
    preferredLanguageInstructions: "Preferred language: zh-CN.",
    subagentsEnabled: true,
    clineWebToolsEnabled: true,
    webSearchRoutingPlan: LOCAL_WEB_SEARCH_ROUTING_PLAN,
    imageGenerationAvailable: true,
    imageModelId: GPT_IMAGE_2_MODEL_ID,
    enableParallelToolCalling: true,
    yoloModeToggled: false,
    isCliEnvironment: false,
    isTesting: true,
} as SystemPromptContext

function createContext(
    profile: PromptProfile,
    transport: SnapshotTransport,
    overrides: Partial<SystemPromptContext>,
): SystemPromptContext {
    const context = {
        ...baseContext,
        ...overrides,
        promptProfile: profile,
        enableNativeToolCalls: transport === "native",
    }
    return {
        ...context,
        capabilities: {
            mcp: context.mcpHub?.getServers().some((server) => server.status === "connected" && server.disabled !== true)
                ? [{ name: "Snapshot MCP.echo", description: "Returns the complete provided text." }]
                : [],
            skills: [{ name: "review", description: "Review complete Prompt differences." }],
            workflows: [{ name: "release", description: "Run the release workflow." }],
            subagents: context.subagentsEnabled ? [{ name: "reviewer", description: "Review implementation changes." }] : [],
        },
    }
}

const scenarios = SNAPSHOT_PROFILES.flatMap((profile) =>
    SNAPSHOT_TRANSPORTS.flatMap((transport) =>
        PROFILE_SNAPSHOT_CASES.map(({ id, overrides }) => ({
            name: `${profile}/${transport}/${id}`,
            context: createContext(profile, transport, overrides),
            prompt: profileSnapshotName(profile, transport, id, "prompt"),
            tools: transport === "native" ? profileSnapshotName(profile, transport, id, "tools") : undefined,
        })),
    ),
)

describe("complete explicit-profile snapshot matrix", () => {
    afterAll(() =>
        checkSnapshotSet(
            snapshotDir,
            scenarios.flatMap(({ prompt, tools }) => (tools ? [prompt, tools] : [prompt])),
        ),
    )

    it.each(scenarios)("$name", async ({ context, prompt, tools }) => {
        const generated = await new SystemPromptGenerator().generate(context)

        expect(generated.profile).toBe(context.promptProfile)
        expect(generated.warnings).toEqual([])
        await checkSnapshot(snapshotDir, prompt, generated.systemPrompt)
        if (tools) await checkSnapshot(snapshotDir, tools, `${JSON.stringify(generated.tools ?? [], null, 2)}\n`)
    })
})

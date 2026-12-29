import type { UiAskSpawnTask } from "@shared/ExtensionMessage"
import { AvailableModelsResponse, ModelInfo } from "@shared/proto/dline/models"
import { ApiProfile, ApiProfilesResponse } from "@shared/proto/dline/profile"
import type { SpawnTaskChoice } from "@shared/proto/dline/task"
import { resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import { withTaskModel } from "@shared/providers/task-model"
import { type SpawnSelection, spawnSelection } from "@shared/spawn-task"
import { isOpenAiServiceTier } from "@shared/storage/types"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { type ReactNode, useState } from "react"
import { spyOn } from "storybook/test"
import { createChatStoryState } from "@/config/storybook/chatStoryFixtures"
import { ExtensionStateContext, useExtensionState } from "@/context/ExtensionStateContext"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { FileServiceClient, ModelsServiceClient } from "@/services/grpc-client"
import { InteractionHost } from "@/task-interaction/InteractionHost"
import { PendingApprovalCard } from "./chat-view/components/messages/PendingApprovalCard"
import { SpawnTaskRow } from "./SpawnTaskRow"

const request = {
    task: "检查连接超时后，用户取消任务是否还会触发重试。",
    mode: "plan",
    context: "只读检查重试逻辑和现有测试，列出触发条件和建议的修复位置。",
} satisfies UiAskSpawnTask

function effortModel(id: string, effortLevels: string[], defaultEffort: string) {
    return ModelInfo.create({
        id,
        capabilities: { supportsReasoning: true, thinking: { supported: true, mode: "effort", effortLevels, defaultEffort } },
    })
}

const astra = effortModel("gpt-6.3-astra", ["low", "medium", "high", "xhigh"], "high")
const sol = effortModel("gpt-6.2-sol", ["low", "medium", "high"], "medium")
const flash = ModelInfo.create({
    id: "gemini-2.5-flash",
    capabilities: {
        supportsReasoning: true,
        thinking: { supported: true, mode: "budget", minBudget: 1, maxBudget: 24576 },
    },
})
const profiles = [
    ApiProfile.create({
        id: "spawn-astra",
        name: "gpt-pro-astra",
        provider: "openai",
        modelId: astra.id,
        modelInfo: astra,
        openai: { serviceTierEnabled: true, serviceTier: "default", reasoning: { enableThinking: true, effort: "xhigh" } },
        enabled: true,
        usedFor: ["plan", "act"],
    }),
    ApiProfile.create({
        id: "spawn-sol",
        name: "gpt-fast-sol",
        provider: "openai",
        modelId: sol.id,
        modelInfo: sol,
        openai: { serviceTierEnabled: true, serviceTier: "priority", reasoning: { enableThinking: true, effort: "medium" } },
        enabled: true,
        usedFor: ["plan", "act"],
    }),
    ApiProfile.create({
        id: "spawn-budget",
        name: "gemini-flash",
        provider: "gemini",
        modelId: flash.id,
        modelInfo: flash,
        gemini: { reasoning: { enableThinking: true, thinkingBudget: 4096 } },
        enabled: true,
        usedFor: ["plan"],
    }),
]

function findProfile(id: string) {
    const profile = profiles.find((entry) => entry.id === id)
    if (!profile) throw new Error("Unexpected spawn preview Profile")
    return profile
}

function modelsFor(provider: string) {
    return provider === "gemini" ? [flash] : [astra, sol]
}

function mockProfiles() {
    const catalog = spyOn(FileServiceClient, "getApiProfiles").mockResolvedValue(ApiProfilesResponse.create({ profiles }))
    const read = spyOn(ModelsServiceClient, "getAvailableModels").mockImplementation(async ({ profileId }) => {
        const { provider, modelId } = findProfile(profileId)
        const models = modelsFor(provider)
        return AvailableModelsResponse.create({
            status: { profileId, hasSnapshot: true },
            providers: [{ provider, defaultModelId: modelId, models }],
        })
    })
    const refresh = spyOn(ModelsServiceClient, "refreshProviderModels").mockResolvedValue({ values: [] })
    return () => {
        refresh.mockRestore()
        read.mockRestore()
        catalog.mockRestore()
    }
}

function selectedRuntime({ profileId, modelId, effort, budgetTokens, serviceTier }: SpawnTaskChoice) {
    const profile = findProfile(profileId)
    const catalog = {
        defaultModelId: profile.modelId,
        models: Object.fromEntries(modelsFor(profile.provider).map((model) => [model.id, model])),
    }
    const selected = withTaskModel(profile, modelId, catalog)
    return spawnSelection(selected, resolveProfileModelInfo(selected, catalog), {
        effort,
        budgetTokens,
        serviceTier: isOpenAiServiceTier(serviceTier) ? serviceTier : undefined,
    })
}

function ApprovedCard({ selection }: { selection: SpawnSelection }) {
    return (
        <div className="relative px-4 pb-2">
            <div className="chat-message chat-card-viewport relative pt-1">
                <SpawnTaskRow pending={false} text={JSON.stringify({ ...request, approved: selection })} />
            </div>
        </div>
    )
}

function SpawnApproval() {
    const [result, setResult] = useState<SpawnSelection | "rejected">()
    const [expandedRows, setExpandedRows] = useState<Record<number, boolean>>({})
    const parent = createChatStoryState(useExtensionState(), {
        clineMessages: [{ type: "ask", ask: "spawn_task", ts: 1, partial: false, text: JSON.stringify(request) }],
        profileCatalogRevision: 630,
        apiConfiguration: { planModeProfileId: profiles[0].id, actModeProfileId: profiles[1].id },
    })
    if (!parent.taskViewState) throw new Error("Missing spawn preview context")
    const reset = () => setResult(undefined)
    if (result) {
        return (
            <div className="flex min-w-0 flex-col gap-2">
                {result === "rejected" ? (
                    <span className="mx-4 text-xs" role="status">
                        模拟拒绝，未创建独立任务
                    </span>
                ) : (
                    <ApprovedCard selection={result} />
                )}
                <button
                    className="mx-4 cursor-pointer self-start text-xs text-link hover:underline"
                    onClick={reset}
                    type="button">
                    重新预览
                </button>
            </div>
        )
    }
    return (
        <ExtensionStateContext.Provider value={parent}>
            <InteractionHost
                dispatch={async ({ actionId, spawnChoice }) => {
                    if (actionId === "approve" && !spawnChoice) return { accepted: false, result: "invalid_spawn_choice" }
                    setResult(spawnChoice ? selectedRuntime(spawnChoice) : "rejected")
                    return { accepted: true, result: "accepted" }
                }}
                messages={parent.clineMessages}
                renderApprovalCard={(message) => (
                    <PendingApprovalCard
                        chatState={{ expandedRows, setExpandedRows, setActiveQuote: () => {} }}
                        lastModifiedMessage={message}
                        message={message}
                    />
                )}
                showTimeline={false}
                view={parent.taskViewState}
            />
        </ExtensionStateContext.Provider>
    )
}

function Preview({ children }: { children: ReactNode }) {
    return (
        <UiLanguageProvider language="zh-CN">
            <div className="mx-auto flex min-h-screen w-full max-w-lg flex-col justify-center bg-background text-foreground">
                {children}
            </div>
        </UiLanguageProvider>
    )
}

const meta = {
    title: "Views/Chat/Spawn Task",
    parameters: { layout: "fullscreen" },
} satisfies Meta
export default meta

export const Profile: StoryObj<typeof meta> = {
    beforeEach: mockProfiles,
    render: () => (
        <Preview>
            <SpawnApproval />
        </Preview>
    ),
}

export const Approved: StoryObj<typeof meta> = {
    render: () => (
        <Preview>
            <ApprovedCard selection={selectedRuntime({ profileId: profiles[0].id })} />
        </Preview>
    ),
}

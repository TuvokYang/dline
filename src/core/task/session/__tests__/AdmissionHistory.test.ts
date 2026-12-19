import { estimateContextWindowCandidate } from "@core/context/context-management/context-window-projection"
import type { UIMessage } from "@core/storage/UIMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import type { ClineStorageMessage } from "@shared/messages/content"
import { expect, it, vi } from "vitest"
import { estimateContextWindowIndicatorSegments } from "../../ContextWindowIndicatorProjection"
import { MessageStateHandler } from "../../message-state"

vi.mock("@/utils/path", async (original) => ({
    ...(await original<typeof import("@/utils/path")>()),
    getCwd: async () => "/test",
}))
vi.mock("get-folder-size", () => ({ default: { loose: () => new Promise(() => {}) } }))

it("publishes ordered history without awaiting directory traversal or counting a partial reply", async () => {
    const published: HistoryItem[] = []
    const handler = new MessageStateHandler({
        taskId: "test",
        ulid: "test-opening",
        previousSize: 123,
        updateTaskHistory: async (row) => {
            published.push(row)
            return published
        },
        uiMessage: {
            getAll: () => [
                { ts: 1, type: "say", say: "task", text: "topic" },
                { ts: 2, type: "say", say: "text", text: "done" },
                { ts: 3, type: "ask", ask: "resume_task" },
                { ts: 4, type: "say", say: "text", partial: true },
            ],
        } as unknown as UIMessage,
    })
    await handler.updateTaskHistory()
    handler.stopHistory()
    expect(published).toMatchObject([{ ts: 2, size: 123, task: "topic" }])
})

it.each([0, 1, 2, 3])("splits only the latest environment with %i durable messages", (n) => {
    const old = { type: "text" as const, text: "<environment_details>old</environment_details>" }
    const latest = { type: "text" as const, text: '<environment_details>中文\n"quote"</environment_details>' }
    const image = { type: "image" as const, source: { type: "base64" as const, media_type: "image/png" as const, data: "AA==" } }
    const messages: ClineStorageMessage[] = [
        { role: "user", content: [old] },
        { role: "user", content: [image, latest] },
        { role: "assistant", content: "reply" },
    ]
    const providerInput = { systemPrompt: "system", messages, serverTools: [] }
    const stripped = [messages[0], { role: "user", content: [image] }, messages[2]]
    const total = estimateContextWindowCandidate(providerInput)
    const without = estimateContextWindowCandidate({ ...providerInput, messages: stripped })
    const durable = estimateContextWindowCandidate({ ...providerInput, messages: stripped.slice(0, n) })
    expect(estimateContextWindowIndicatorSegments({ providerInput, durableMessageCount: n })).toEqual({
        totalTokens: total,
        environmentTokens: total - without,
        durableContextTokens: durable,
        pendingSendTokens: without - durable,
    })
    expect(messages[1].content).toEqual([image, latest])
})

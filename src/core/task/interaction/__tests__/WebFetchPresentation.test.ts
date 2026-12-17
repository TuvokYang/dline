import type { ToolUse } from "@core/assistant-message"
import type { UiSayTool } from "@shared/ExtensionMessage"
import { DlineDefaultTool } from "@shared/tools"
import { describe, expect, it, vi } from "vitest"
import { WebFetchToolHandler } from "../../tools/handlers/WebFetchToolHandler"
import type { TaskConfig } from "../../tools/types/TaskConfig"

const browser = vi.hoisted(() => ({ goto: vi.fn(), close: vi.fn(async () => undefined) }))
vi.mock("@/services/browser/utils", () => ({
    ensureChromiumExists: async () => ({
        puppeteer: {
            launch: async () => ({
                newPage: async () => ({
                    goto: browser.goto,
                    content: async () => "<nav>Ignored</nav><main>Document body</main>",
                }),
                close: browser.close,
            }),
        },
    }),
}))
vi.mock("@/core/storage/StateManager", () => ({ StateManager: { get: () => ({ getGlobalSettingsKey: () => ({}) }) } }))
vi.mock("@/services/telemetry", () => ({ telemetryService: { captureToolUsage: vi.fn() } }))
vi.mock("../../tools/utils/ToolHookUtils", () => ({ ToolHookUtils: { runPreToolUseIfEnabled: async () => {} } }))

async function fetchRows() {
    const rows: UiSayTool[] = []
    const task = {
        taskState: { operationSignal: new AbortController().signal },
        webToolsEnabled: true,
        api: { getModel: () => ({ id: "fixture" }) },
        callbacks: { say: async (_kind: string, text: string) => rows.push(JSON.parse(text)) },
    } as unknown as TaskConfig
    const url = "https://example.invalid/page"
    const call = { name: DlineDefaultTool.WEB_FETCH, params: { url }, ts: 42 } as ToolUse
    browser.close.mockClear()
    await new WebFetchToolHandler().execute(task, call)
    expect(browser.close).toHaveBeenCalledOnce()
    expect(rows[0].webFetch).toMatchObject({ status: "running", url })
    expect(rows[0].webFetch).not.toHaveProperty("statusCode")
    return rows.at(-1)?.webFetch
}

describe("local Web Fetch presentation", () => {
    it("preserves the navigation response independently of successful page extraction", async () => {
        browser.goto.mockResolvedValueOnce({ status: () => 404 })
        expect(await fetchRows()).toMatchObject({ status: "completed", statusCode: 404, content: "Document body" })
    })

    it("does not invent a response code for a same-document navigation or a timeout", async () => {
        browser.goto.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("Timeout"))
        const samePage = await fetchRows()
        expect(samePage).toMatchObject({ status: "completed", content: "Document body" })
        expect(samePage).not.toHaveProperty("statusCode")
        const failed = await fetchRows()
        expect(failed).toMatchObject({ status: "failed", error: "Timeout" })
        expect(failed).not.toHaveProperty("statusCode")
    })
})

import { EventEmitter } from "node:events"
import { mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { convertToOpenAIResponsesInput } from "@core/api/transform/openai-response-format"
import { isTaskReadScopePath } from "@core/artifacts/runtime"
import type { ToolUse } from "@core/assistant-message"
import { getTaskTempSectionDirectory, TaskTempSection } from "@core/storage/task-temp"
import type { UiSayTool } from "@shared/ExtensionMessage"
import { projectInternalMessagesForProvider } from "@shared/messages/content"
import { mockFetchForTesting } from "@shared/net"
import { DlineDefaultTool } from "@shared/tools"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { WebFetchToolHandler } from "../../tools/handlers/WebFetchToolHandler"
import { normalizeToolExecutionResult } from "../../tools/ToolExecutionResult"
import type { TaskConfig } from "../../tools/types/TaskConfig"

const browser = vi.hoisted(() => ({ goto: vi.fn(), close: vi.fn(async () => undefined), send: vi.fn() }))
const session = Object.assign(new EventEmitter(), { send: browser.send })
const target = { createCDPSession: async () => session }
vi.mock("@core/storage/disk", async () => import("@core/storage/documents-path"))
vi.mock("@/services/browser/utils", () => ({
    ensureChromiumExists: async () => ({
        puppeteer: {
            launch: async () => ({
                newPage: async () => ({
                    ...target,
                    browser: () => ({ target: () => target }),
                    setCacheEnabled: async () => {},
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

beforeEach(() => {
    session.removeAllListeners()
    browser.close.mockClear()
    browser.goto.mockReset()
    browser.send.mockReset().mockResolvedValue({ frameTree: { frame: { id: "top" } } })
})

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
    const result = normalizeToolExecutionResult(await new WebFetchToolHandler().execute(task, call))
    expect(browser.close).toHaveBeenCalledOnce()
    expect(rows[0].webFetch).toMatchObject({ status: "running", url })
    expect(rows[0].webFetch).not.toHaveProperty("statusCode")
    return { ...rows.at(-1)?.webFetch, succeeded: result.succeeded }
}

describe("local Web Fetch presentation", () => {
    it("preserves the navigation response independently of successful page extraction", async () => {
        browser.goto.mockResolvedValueOnce({ status: () => 404 })
        const page = await fetchRows()
        expect(page).toMatchObject({ status: "completed", statusCode: 404, content: "Document body" })
        expect(page.succeeded).toBeUndefined()
    })

    it("does not invent a response code for a same-document navigation or a timeout", async () => {
        browser.goto.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("Timeout"))
        const samePage = await fetchRows()
        expect(samePage).toMatchObject({ status: "completed", content: "Document body", succeeded: true })
        expect(samePage).not.toHaveProperty("statusCode")
        const failed = await fetchRows()
        expect(failed).toMatchObject({ status: "failed", error: "Timeout" })
        expect(failed.succeeded).toBeUndefined()
        expect(failed).not.toHaveProperty("statusCode")
    })
})

/** A single blank page with a real cross-reference table; no external resources. */
function examplePdf(comment = ""): Buffer {
    let body = `%PDF-1.4\n${comment ? `%${comment}\n` : ""}`
    const entries = ["0000000000 65535 f "]
    for (const object of [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> >>",
    ]) {
        entries.push(`${String(body.length).padStart(10, "0")} 00000 n `)
        body += `${entries.length - 1} 0 obj\n${object}\nendobj\n`
    }
    return Buffer.from(
        `${body}xref\n0 4\n${entries.join("\n")}\ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`,
    )
}

const limits = { maxTotalBytes: 4096, maxTotalPages: 2 }
const pdfUrl = "https://example.invalid/download.PDF?version=1#page=1"
const indirectUrl = "https://example.invalid/get?id=8"
const taskId = "fetch-task"

function pausePdfNavigation() {
    browser.goto.mockImplementationOnce((url) => {
        session.emit("Fetch.requestPaused", {
            frameId: "top",
            requestId: "request",
            request: { url },
            responseStatusCode: 200,
            responseHeaders: [{ name: "Content-Type", value: "application/pdf" }],
        })
        return new Promise(() => {})
    })
}

async function runFetch(url = pdfUrl, input: typeof limits | null = limits, controller = new AbortController()) {
    const rows: UiSayTool[] = []
    const task = {
        taskId,
        taskState: { operationSignal: controller.signal },
        webToolsEnabled: true,
        api: { getModel: () => ({ id: "fixture" }), getDocumentInputLimits: () => input ?? undefined },
        callbacks: { say: async (_kind: string, text: string) => rows.push(JSON.parse(text)) },
    } as unknown as TaskConfig
    const call = { name: DlineDefaultTool.WEB_FETCH, params: { url }, ts: 51 } as ToolUse
    const result = normalizeToolExecutionResult(await new WebFetchToolHandler().execute(task, call))
    return { ...result, row: rows.at(-1)?.webFetch }
}

describe("PDF delivery through local Web Fetch", () => {
    let root: string
    let directory: string
    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), "web-fetch-"))
        vi.stubEnv("DLINE_DOCS_DIR", root)
        await mkdir(path.join(root, "tasks", taskId), { recursive: true })
        directory = getTaskTempSectionDirectory(taskId, TaskTempSection.WebFetch)
    })
    afterEach(async () => {
        vi.unstubAllEnvs()
        await rm(root, { recursive: true, force: true })
    })

    it("keeps a private PDF and sends the identical bytes natively without an intervening file tool", async () => {
        const bytes = examplePdf()
        const response = new Response(new Uint8Array(bytes), {
            headers: {
                "Content-Type": "application/pdf; version=1.4",
                "Content-Disposition": 'attachment; filename="../bad.cmd"',
            },
        })
        const fetched = await mockFetchForTesting(
            async () => response,
            () => runFetch(),
        )
        expect(fetched.row).toMatchObject({ status: "completed", statusCode: 200 })
        expect(fetched.succeeded).toBe(true)
        const [name] = await readdir(directory)
        expect(name).toMatch(/^[\da-f-]{36}\.pdf$/)
        expect(await readFile(path.join(directory, name))).toEqual(bytes)
        expect(isTaskReadScopePath(taskId, path.join(directory, name))).toBe(false)
        expect(isTaskReadScopePath(taskId, path.join(root, "tasks", taskId, "tmp", "command-logs", "test.log"))).toBe(true)
        expect(fetched.documents).toMatchObject([{ path: name, byte_length: bytes.length, page_count: 1 }])
        expect(JSON.stringify([fetched.row, fetched.response])).not.toContain(bytes.toString("base64"))
        expect(JSON.stringify(fetched)).not.toContain(root.replaceAll("\\", "/"))
        const history = [{ role: "user" as const, content: [...(fetched.documents ?? [])] }]
        const messages = projectInternalMessagesForProvider(history, { documentInput: limits })
        const native = convertToOpenAIResponsesInput(messages).input
        expect(JSON.stringify(native)).toContain(`data:application/pdf;base64,${bytes.toString("base64")}`)
        expect(JSON.stringify(projectInternalMessagesForProvider(history))).not.toContain(bytes.toString("base64"))
        expect(browser.goto).not.toHaveBeenCalled()
    })

    it("keeps PDFs with distinct cross-reference offsets independent across requests", async () => {
        for (const lines of [1, 3, 9, 20, 4096]) {
            const bytes = examplePdf("document comment\n%".repeat(lines))
            const result = await mockFetchForTesting(
                async () => new Response(new Uint8Array(bytes)),
                () => runFetch(pdfUrl, { ...limits, maxTotalBytes: 100_000 }),
            )
            expect(result.row?.error).toBeUndefined()
            expect(result.documents?.[0]).toMatchObject({ data: bytes.toString("base64"), page_count: 1 })
        }
        expect(await readdir(directory)).toHaveLength(5)
    })

    it("takes a PDF response stream before a viewer or download can consume the navigation", async () => {
        const bytes = examplePdf("browser response")
        browser.send.mockImplementation(async (method) => {
            if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "top" } } }
            if (method === "Fetch.takeResponseBodyAsStream") return { stream: "fixture" }
            if (method === "IO.read") return { data: bytes.toString("base64"), base64Encoded: true, eof: true }
            return {}
        })
        pausePdfNavigation()
        const result = await runFetch(indirectUrl)
        expect(result.documents?.[0]?.data).toBe(bytes.toString("base64"))
        expect(browser.send).toHaveBeenCalledWith("Browser.setDownloadBehavior", { behavior: "deny" })
        expect(browser.send).toHaveBeenCalledWith("IO.close", { handle: "fixture" })
        expect(browser.send).not.toHaveBeenCalledWith("Fetch.continueRequest", expect.anything())
        expect(browser.close).toHaveBeenCalledOnce()
    })

    it.each([
        ["invalid body", Buffer.from("not a PDF"), 200, limits],
        ["damaged PDF", Buffer.from("%PDF-1.4\nbroken\n%%EOF"), 200, limits],
        ["partial response", examplePdf(), 206, limits],
        ["oversize stream", examplePdf(), 200, { ...limits, maxTotalBytes: 30 }],
        ["page budget", examplePdf(), 200, { ...limits, maxTotalPages: 0 }],
    ] as const)("rejects %s before saving or sending", async (_, data, status, budget) => {
        const response = new Response(new Uint8Array(data), { status })
        const result = await mockFetchForTesting(
            async () => response,
            () => runFetch(pdfUrl, budget),
        )
        expect(result.row?.status).toBe("failed")
        expect(result.succeeded).toBeUndefined()
        expect(result.documents).toBeUndefined()
        await expect(readdir(directory)).rejects.toMatchObject({ code: "ENOENT" })
    })

    it("does not fetch a direct PDF for a model without native PDF input", async () => {
        const transport = vi.fn(async () => new Response(new Uint8Array(examplePdf())))
        const result = await mockFetchForTesting(transport, () => runFetch(pdfUrl, null))
        expect(result.row?.status).toBe("failed")
        expect(result.documents).toBeUndefined()
        expect(transport).not.toHaveBeenCalled()
        expect(browser.send).not.toHaveBeenCalled()
        expect(browser.goto).not.toHaveBeenCalled()
        expect(browser.close).not.toHaveBeenCalled()
        await expect(readdir(directory)).rejects.toMatchObject({ code: "ENOENT" })
    })

    it("stops a suffixless PDF at the response headers when native input is unavailable", async () => {
        pausePdfNavigation()
        const result = await runFetch(indirectUrl, null)
        expect(result.row?.status).toBe("failed")
        expect(result.documents).toBeUndefined()
        expect(browser.send).toHaveBeenCalledWith("Browser.setDownloadBehavior", { behavior: "deny" })
        const methods = browser.send.mock.calls.map(([method]) => method)
        expect(methods).not.toContain("Fetch.takeResponseBodyAsStream")
        expect(methods).not.toContain("IO.read")
        expect(methods).not.toContain("Fetch.continueRequest")
        expect(browser.close).toHaveBeenCalledOnce()
        await expect(readdir(directory)).rejects.toMatchObject({ code: "ENOENT" })
    })

    it("forwards cancellation without publishing a document or a successful row", async () => {
        const controller = new AbortController()
        let signal: AbortSignal | null | undefined
        const result = await mockFetchForTesting(
            async (_url, init) => {
                signal = init?.signal
                controller.abort()
                return new Response(new Uint8Array(examplePdf()))
            },
            () => runFetch(pdfUrl, limits, controller),
        )
        expect(signal?.aborted).toBe(true)
        expect(result.documents).toBeUndefined()
        expect(result.row?.status).not.toBe("completed")
        await expect(readdir(directory)).rejects.toMatchObject({ code: "ENOENT" })
    })

    it("refuses a redirected storage section without writing outside the task", async () => {
        const other = path.join(root, "other")
        await mkdir(other)
        await mkdir(path.dirname(directory))
        await symlink(other, directory, "junction")
        const result = await mockFetchForTesting(
            async () => new Response(new Uint8Array(examplePdf())),
            () => runFetch(),
        )
        expect(result.row?.status).toBe("failed")
        expect(result.documents).toBeUndefined()
        expect(await readdir(other)).toEqual([])
    })
})

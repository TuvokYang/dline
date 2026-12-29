import { mcpStartMessage } from "@shared/chat/mcpResponseRows"
import { normalizeCodeExecutionOutput } from "@shared/code-execution-tools"
import { formatCommandLogNotice, formatLargeOutputLogNotice } from "@shared/command-log-notice"
import type { UiMessage } from "@shared/ExtensionMessage"
import { inlinePreview } from "@shared/preview"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { PreviewCard } from "@/components/preview/PreviewCard"
import CodeExecutionRow from "../CodeExecutionRow"
import { CommandOutputContent, CommandOutputRow } from "../CommandOutputRow"
import { ExpandedCompactionSummary } from "../CompactionSummaryView"
import { completion, finishedRequest, readFile, userFeedback } from "../chat-view/components/messages/activityFoldStoryFixtures"
import { isActivityFold } from "../chat-view/utils/chatRowKinds"
import { groupChatRows, resolveMessageRowExpanded, toggleMessageRowExpansion } from "../chat-view/utils/messageUtils"
import { DiffEditRow } from "../DiffEditRow"
import LoadCapabilityRow from "../LoadCapabilityRow"
import McpCallRow from "../McpCallRow"
import WebFetchRow from "../WebFetchRow"
import WebSearchRow from "../WebSearchRow"

const videoBridge = vi.hoisted(() => ({ postMessage: vi.fn(), opening: { taskId: "task", taskInstanceId: "opening" } }))
vi.mock("@/config/platform.config", () => ({
    PLATFORM_CONFIG: { type: 0, postMessage: videoBridge.postMessage },
    PlatformType: { VSCODE: 0 },
}))
vi.mock("@/context/ExtensionStateContext", () => ({
    useExtensionState: () => ({ taskViewState: videoBridge.opening, mcpServers: [], mcpMarketplaceCatalog: { items: [] } }),
}))
const openUrl = vi.hoisted(() => vi.fn().mockResolvedValue({}))
const openPreview = vi.hoisted(() => vi.fn().mockResolvedValue({}))
vi.mock("@/services/grpc-client", () => ({
    FileServiceClient: {},
    TaskServiceClient: { openPreview },
    UiServiceClient: { openUrl },
}))

describe("tool card content across disclosure and history", () => {
    it("renders complete progress snapshots without interpreting fenced examples or changing surrounding prose", () => {
        const block = "<task_progress>\r\n# Recovery\r\n## Inputs\r\n- [x] Checked\r\n- [ ] Retry\r\n</task_progress>"
        const card = (content: string) => <ExpandedCompactionSummary content={content} />
        const { rerender, container } = render(card(`Before\n${block.slice(0, -3)}`))
        expect(screen.queryByTestId("compaction-task-progress")).toBeNull()
        rerender(card(`Before\n${block}\nAfter`))
        const progress = screen.getByTestId("compaction-task-progress")
        expect(container).toHaveTextContent(/Before.*Recovery.*1\/2.*Inputs.*Checked.*Retry.*After/)
        expect(progress.querySelector('[data-checked="true"]')).toHaveTextContent("Checked")
        expect(progress.querySelector('[data-checked="false"]')).toHaveTextContent("Retry")
        expect(container.textContent).not.toContain("task_progress")
        rerender(card(`~~~xml\n${block}\n~~~`))
        expect(screen.queryByTestId("compaction-task-progress")).toBeNull()
        expect(container.querySelector("code")).toHaveTextContent("<task_progress>")
        rerender(card(`${block}\n\nBetween\n\n${block.replace("[ ]", "[x]")}`))
        const snapshots = screen.getAllByTestId("compaction-task-progress")
        expect(snapshots).toHaveLength(2)
        expect(snapshots[0]).toHaveTextContent("1/2")
        expect(snapshots[1]).toHaveTextContent("2/2")
        expect(container).toHaveTextContent(/Retry.*Between.*Recovery/)
    })

    it("keeps output out of the folded command and restores every line on expansion", () => {
        const command = "npm test"
        const message: UiMessage = {
            type: "say",
            say: "command",
            ts: 42,
            command,
            commandStatus: "completed",
            exitCode: 0,
            commandOutput: "first line\r\n\x1b[31m最终_🚀\x1b[0m\tCOLUMN\b",
        }
        const card = (isCollapsed: boolean) => (
            <CommandOutputRow
                isCollapsed={isCollapsed}
                isOutputFullyExpanded={false}
                message={message}
                onToggleCollapsed={vi.fn()}
                setIsOutputFullyExpanded={vi.fn()}
            />
        )
        const { rerender } = render(card(true))
        expect(screen.getByTestId("command-preview")).toHaveTextContent(command)
        expect(screen.getByTestId("command-card")).not.toHaveTextContent(/最终|first line/)
        rerender(card(false))
        const output = screen.getByTestId("command-output-scroll")
        expect(output).toHaveTextContent(/first line.*最终_🚀→ COLUMN⌫/)
        expect(output.textContent).not.toContain("\x1b")
        rerender(card(true))
        expect(screen.getByTestId("command-card")).not.toHaveTextContent(/最终|first line/)
    })

    it.each(["default", "activity"] as const)("separates the log link from streamed %s output, even at EOF", (presentation) => {
        const logFilePath = "C:\\task logs\\command_17.log"
        const notice =
            presentation === "activity"
                ? formatLargeOutputLogNotice({ lineCount: 1000, byteCount: 16384, logFilePath })
                : formatCommandLogNotice(logFilePath)
        const card = (output: string) => (
            <CommandOutputContent
                isContainerExpanded
                isOutputFullyExpanded={false}
                onToggle={vi.fn()}
                output={output}
                presentation={presentation}
            />
        )
        const { rerender } = render(card(`building\n${notice}`))
        const output = screen.getByTestId("command-output-scroll")
        expect(output).toHaveTextContent(/^building$/)
        expect(screen.getByRole("button", { name: /command_17\.log/ }).title).toContain(logFilePath)
        rerender(card(`building\r\n${notice}\r\nfinished`))
        expect(output).toHaveTextContent(/^building finished$/)
        rerender(card(notice))
        expect(output).toHaveTextContent("No output")
        expect(screen.getByRole("button", { name: /command_17\.log/ })).toBeVisible()
    })

    it("times parallel MCP calls only in Activities and freezes the duration at the matching response", () => {
        vi.useFakeTimers()
        vi.setSystemTime(12_000)
        const call: UiMessage = {
            ts: 500,
            type: "say",
            say: "use_mcp_server",
            text: JSON.stringify({ serverName: "fixture", type: "use_mcp_tool", toolName: "check" }),
        }
        const messages: UiMessage[] = [call, { ...call, ts: 700 }]
        const card = (activity: boolean) => (
            <McpCallRow activity={activity} isExpanded={false} message={call} messages={messages} onToggleExpand={vi.fn()} />
        )
        try {
            const { rerender } = render(card(true))
            expect(screen.queryByTestId("mcp-timing")).toBeNull()
            messages.push(
                { ts: 5000, type: "say", say: "mcp_server_request_started", text: mcpStartMessage(500, 75) },
                { ts: 8000, type: "say", say: "mcp_server_request_started", text: mcpStartMessage(700, 30) },
            )
            rerender(card(false))
            expect(screen.queryByTestId("mcp-timing")).toBeNull()
            rerender(card(true))
            expect(screen.getByTestId("mcp-runtime-timeout")).toHaveTextContent("75 s")
            expect(screen.getByTestId("mcp-elapsed")).toHaveTextContent("7s")
            act(() => vi.advanceTimersByTime(2000))
            expect(screen.getByTestId("mcp-elapsed")).toHaveTextContent("9s")
            messages.push({
                ts: 14_500,
                type: "say",
                say: "mcp_server_response",
                text: JSON.stringify({ type: "mcp_server_response", requestTs: 500, responses: ["failed"], isError: true }),
            })
            rerender(card(true))
            act(() => vi.advanceTimersByTime(5000))
            expect(screen.getByTestId("mcp-call")).toHaveAttribute("data-status", "failed")
            expect(screen.getByTestId("mcp-elapsed")).toHaveTextContent("9s")
            rerender(card(false))
            expect(screen.queryByTestId("mcp-timing")).toBeNull()
        } finally {
            vi.useRealTimers()
        }
    })

    it("shows only a reported HTTP status and retains the page when reopened", () => {
        const page = { schemaVersion: 1, url: "https://example.invalid", status: "completed", content: "Page" } as const
        const { rerender } = render(<WebFetchRow pendingApproval={false} webFetch={{ ...page, statusCode: 206 }} />)
        const header = screen.getByTestId("web-fetch-header")
        const results = screen.getByTestId("web-fetch-details-toggle")
        expect(screen.queryByTestId("web-fetch-request-toggle")).toBeNull()
        expect(results).toBeVisible()
        expect(results).toHaveAttribute("aria-expanded", "false")
        expect(screen.queryByTestId("web-fetch-results")).toBeNull()
        fireEvent.click(results)
        expect(screen.getByTestId("web-fetch-results")).toHaveTextContent(page.content)
        fireEvent.click(header)
        expect(header).toHaveTextContent(page.url)
        expect(header).toHaveTextContent("HTTP 206")
        fireEvent.click(header)
        expect(screen.getByTestId("web-fetch-results")).toHaveTextContent(page.content)
        expect(screen.getByTestId("web-fetch-card")).toHaveTextContent("HTTP 206")
        fireEvent.click(header)
        rerender(<WebFetchRow pendingApproval={false} webFetch={page} />)
        expect(header).not.toHaveTextContent(/HTTP \d{3}/)
    })

    it("keeps the search source, query and result count visible before opening the result list", () => {
        const items = [
            { title: "Guide", url: "https://example.invalid/a", snippet: "first excerpt" },
            { title: "Notes", url: "https://example.invalid/b", snippet: "second excerpt" },
        ]
        const source = { id: "search", label: "Fixture engine", execution: "dline" } as const
        const query = "retry rules"
        render(
            <WebSearchRow pendingApproval={false} webSearch={{ schemaVersion: 1, status: "completed", source, query, items }} />,
        )
        const details = screen.getByTestId("web-search-details-toggle")
        expect(screen.queryByTestId("web-search-request-toggle")).toBeNull()
        expect(details).toBeVisible()
        expect(details).toHaveTextContent(String(items.length))
        expect(screen.getByText(query)).toBeVisible()
        expect(screen.getByTestId("web-search-card")).toHaveTextContent(source.label)
        expect(screen.queryByTestId("web-search-results")).toBeNull()
        fireEvent.click(details)
        for (const { title, url, snippet } of items) {
            expect(screen.getByText(title)).toBeVisible()
            expect(screen.getByText(url)).toBeVisible()
            expect(screen.getByText(snippet)).toBeVisible()
        }
        fireEvent.click(details)
        expect(screen.queryByTestId("web-search-results")).toBeNull()
        expect(screen.getByText(query)).toBeVisible()
    })

    it.each(["web-search", "web-fetch"])("keeps %s request, results and URL actions independent", (kind) => {
        // jsdom has no layout. Give each request entry three wrapped lines.
        const width = vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(240)
        const height = vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(60)
        const queries = ["timeout policy", "retry intervals", "cancel a retry"]
        const url = `https://example.invalid/?q=${"retry".repeat(40)}`
        const page = { schemaVersion: 1, status: "completed", url, prompt: queries.join("\n"), content: "Page" } as const
        const operation = { type: "search" as const, queries }
        const items = [{ url, title: "Guide" }]
        openUrl.mockClear()
        try {
            render(
                <>
                    <style>{`[data-testid="${kind}-request"] * { line-height: 20px; }`}</style>
                    {kind === "web-fetch" ? (
                        <WebFetchRow pendingApproval={false} webFetch={page} />
                    ) : (
                        <WebSearchRow
                            pendingApproval={false}
                            webSearch={{ schemaVersion: 1, status: "completed", operation, items }}
                        />
                    )}
                </>,
            )
            const header = screen.getByTestId(`${kind}-header`)
            const request = screen.getByTestId(`${kind}-request`)
            const toggle = screen.getByTestId(`${kind}-request-toggle`)
            const details = screen.getByTestId(`${kind}-details-toggle`)
            expect(toggle).toHaveAttribute("aria-controls", request.id)
            expect(toggle).toHaveAttribute("aria-expanded", "false")
            fireEvent.click(toggle)
            expect(details).toHaveAttribute("aria-expanded", "false")
            for (const query of queries) expect(request).toHaveTextContent(query)
            fireEvent.click(details)
            fireEvent.click(header)
            expect(request).not.toBeVisible()
            fireEvent.click(header)
            expect(screen.getByTestId(`${kind}-request-toggle`)).toHaveAttribute("aria-expanded", "true")
            expect(screen.getByTestId(`${kind}-results`)).toHaveTextContent(kind === "web-fetch" ? page.content : items[0].title)
            fireEvent.click(toggle)
            expect(details).toHaveAttribute("aria-expanded", "true")
            expect(openUrl).not.toHaveBeenCalled()
            if (kind === "web-fetch") {
                fireEvent.click(screen.getByRole("button", { name: url }))
                expect(openUrl).toHaveBeenCalledWith(expect.objectContaining({ value: url }))
                expect(toggle).toHaveAttribute("aria-expanded", "false")
            }
        } finally {
            width.mockRestore()
            height.mockRestore()
        }
    })

    it.each(["skill", "workflow", "mcp"] as const)("discloses the full %s details only after expansion", (kind) => {
        const description = "Check connection and retry history"
        const schema = { properties: { path: { type: "string" } } }
        const payload = {
            tool: "loadCapability" as const,
            kind,
            name: "workspace.check",
            status: "completed" as const,
            summary: `workspace.check: ${description}`,
            details: [
                { label: "Description", value: description },
                kind === "mcp" ? { label: "Input schema", value: schema } : { label: "Path", value: "nested/".repeat(100) },
            ],
            body: kind === "mcp" ? undefined : "Read all lines\n".repeat(100),
        }
        const toggle = vi.fn()
        const row = (expanded: boolean) => <LoadCapabilityRow isExpanded={expanded} onToggleExpand={toggle} payload={payload} />
        const { rerender } = render(row(false))
        const header = screen.getByRole("button", { expanded: false })
        expect(header).toHaveTextContent(payload.name)
        expect(header).not.toHaveTextContent(description)
        expect(screen.queryByRole("definition")).toBeNull()
        fireEvent.click(header)
        expect(toggle).toHaveBeenCalledOnce()
        rerender(row(true))
        const fields = screen.getAllByRole("definition")
        expect(fields[0].textContent).toBe(description)
        if (kind === "mcp") expect(JSON.parse(fields[1].textContent!)).toEqual(schema)
        else {
            expect(fields[1].textContent).toBe(payload.details[1].value)
            expect(screen.getByTestId("load-capability-details-scroll").querySelector("pre")?.textContent).toBe(payload.body)
        }
        rerender(row(false))
        expect(screen.queryByText(description)).toBeNull()
        expect(screen.queryByTestId("load-capability-details-scroll")).toBeNull()
    })

    it("keeps summary-only history and load failures accessible behind the heading", () => {
        const base = { tool: "loadCapability", name: "review", kind: "skill" } as const
        const legacy = { ...base, status: "completed" as const, summary: "Original description" }
        const failed = { ...base, status: "failed" as const, error: "Not available" }
        const { rerender } = render(<LoadCapabilityRow isExpanded onToggleExpand={vi.fn()} payload={legacy} />)
        expect(screen.getByText(legacy.summary)).toBeVisible()
        rerender(<LoadCapabilityRow isExpanded={false} onToggleExpand={vi.fn()} payload={failed} />)
        expect(screen.queryByText(failed.error)).toBeNull()
        expect(screen.getByRole("button", { expanded: false })).toBeEnabled()
        rerender(<LoadCapabilityRow isExpanded onToggleExpand={vi.fn()} payload={failed} />)
        expect(screen.getByText(failed.error)).toBeVisible()
    })

    it("preserves stream order and falls back to legacy output without visible stream labels", () => {
        const card = (content: unknown) => (
            <CodeExecutionRow
                codeExecution={{ schemaVersion: 1, status: "completed", output: normalizeCodeExecutionOutput({ content }) }}
                pendingApproval={false}
            />
        )
        const legacy = { stdout: "AB", stderr: "E", return_code: 0, files: ["out.txt"] }
        const { rerender } = render(
            card({
                ...legacy,
                chunks: [
                    { stream: "stdout", text: "A" },
                    { stream: "stderr", text: "E" },
                    { stream: "stdout", text: "B" },
                ],
            }),
        )
        const streams = () => screen.getAllByRole("group").map((node) => [node.dataset.stream, node.textContent])
        expect(streams()).toEqual([
            ["stdout", "A"],
            ["stderr", "E"],
            ["stdout", "B"],
        ])
        const header = screen.getByTestId("code-execution-header")
        fireEvent.click(header)
        expect(header).toHaveTextContent("0")
        fireEvent.click(header)
        rerender(card({ ...legacy, chunks: [{ stream: "unknown", text: "discard" }] }))
        expect(streams()).toEqual([
            ["stdout", "AB"],
            ["stderr", "E"],
        ])
        expect(screen.getByTestId("code-execution-output")).toHaveTextContent("out.txt")
    })

    it("plays only the current host grant, releases it and keeps a missing path visible when folded", () => {
        const path = "media/sunset.mp4"
        const preview = {
            previewId: "preview",
            versionId: "version",
            framework: "html",
            title: "Sunset",
            mediaFormat: "mp4",
            inline: { kind: "linked_video", path },
        } as const
        const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {})
        videoBridge.postMessage.mockClear()
        try {
            const { container, unmount } = render(<PreviewCard preview={preview} />)
            const [request] = videoBridge.postMessage.mock.calls[0]
            expect(request).toEqual({
                ...videoBridge.opening,
                type: "dlineOpenVideo",
                requestId: expect.any(String),
                previewId: preview.previewId,
                versionId: preview.versionId,
            })
            const reply = (requestId: string, result: unknown) => {
                const data = { type: "dlineVideo", requestId, result }
                act(() => {
                    window.dispatchEvent(new MessageEvent("message", { data }))
                })
            }
            const url = `http://127.0.0.1:43210/dline-video/${"a".repeat(64)}`
            reply("stale", { url, format: "mp4" })
            expect(container.querySelector("video")).toBeNull()
            reply(request.requestId, { url, format: "mp4" })
            expect(container.querySelector("video")).toHaveAttribute("src", url)
            reply(request.requestId, { error: "path_missing" })
            expect(container.querySelector("video")).toBeNull()
            const notice = screen.getByTestId("preview-video-notice")
            const header = screen.getByTestId("preview-header")
            expect(notice).toHaveTextContent(path)
            const message = notice.textContent
            expect(header).not.toContainElement(notice)
            expect(header).not.toHaveTextContent(path)
            expect(header).toHaveTextContent(preview.title)
            fireEvent.click(header)
            expect(header).toHaveTextContent(message!)
            expect(header.textContent?.split(path)).toHaveLength(2)
            expect(screen.getByTestId("preview-video-notice")).toBeVisible()
            fireEvent.click(header)
            expect(header).not.toHaveTextContent(path)
            expect(screen.getByTestId("preview-video-notice")).toHaveTextContent(path)
            unmount()
            expect(videoBridge.postMessage.mock.calls.slice(1)).toEqual([
                [{ type: "dlineReleaseVideo", requestId: request.requestId }],
            ])
        } finally {
            load.mockRestore()
        }
    })

    it("replaces an unsupported clip with its error instead of leaving a blank player", () => {
        const preview = {
            title: "clip.mp4",
            framework: "html",
            previewId: "clip",
            versionId: "video-v1",
            inline: { kind: "media", src: "data:video/mp4;base64,AAAAIGZ0eXA=" },
        } as const
        const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {})
        try {
            const { container } = render(<PreviewCard preview={preview} />)
            const video = container.querySelector("video")!
            Object.defineProperty(video, "error", { value: { code: 4 } })
            fireEvent.error(video)
            expect(screen.getByTestId("preview-video-notice")).toBeVisible()
            expect(screen.queryByTestId("preview-player")).toBeNull()
            expect(screen.getByRole("button", { name: "Open preview in editor" })).toBeEnabled()
        } finally {
            load.mockRestore()
        }
    })

    it.each(["none", "round", "message_segment", "user_turn"] as const)("keeps previews manual at %s level", (level) => {
        const card = { previewId: "chart", versionId: "v1", title: "Chart", framework: "html" }
        const text = JSON.stringify({ tool: "preview", preview: card })
        const preview = { ts: 4, type: "say", say: "tool", text } as const
        const before = [userFeedback(1, "Show chart"), finishedRequest(2), readFile(3, "a.ts"), preview]
        const after = [...before, finishedRequest(5), readFile(6, "b.ts"), completion(7, "Done")]
        expect(resolveMessageRowExpanded(preview, {}, before)).toBe(true)
        const closed = toggleMessageRowExpansion(preview, {}, before)
        const rows = groupChatRows(after, undefined, { level })
        expect(rows).toContain(preview)
        const folded = rows.filter(isActivityFold).flat()
        expect(folded.some((item) => item.ts === preview.ts)).toBe(false)
        expect(rows.some(isActivityFold)).toBe(level !== "none")
        expect(resolveMessageRowExpanded(preview, {}, after)).toBe(true)
        expect(resolveMessageRowExpanded(preview, closed, after)).toBe(false)
        expect(resolveMessageRowExpanded(preview, toggleMessageRowExpansion(preview, closed, after), after)).toBe(true)
    })

    it("opens the exact published SVG from a separate action even when folded, and allows retry", async () => {
        const preview = {
            title: "drawing.svg",
            framework: "html",
            mediaFormat: "svg",
            previewId: "chart",
            versionId: "v2",
        } as const
        const content = `<svg viewBox="0 0 1080 760"><defs><circle id="wheel" r="20"/></defs>
            <use href="#wheel"/><use href="https://example.invalid/external.svg#item"/>
            <script>bad()</script><animate attributeName="x" dur="2s" from="0" to="100"/></svg>`
        const inline = inlinePreview(preview, [{ path: preview.title, content }])
        render(<PreviewCard preview={{ ...preview, inline }} />)
        const header = screen.getByTestId("preview-header")
        const frame = screen.getByTestId("preview-player").querySelector("iframe")!
        expect(frame).toHaveAttribute("title", preview.title)
        const body = new DOMParser().parseFromString(frame.getAttribute("srcdoc")!, "text/html")
        expect(body.querySelector('use[href="#wheel"]')).not.toBeNull()
        expect(body.querySelector('script, [href^="https:"]')).toBeNull()
        expect(frame).toHaveAttribute("sandbox", "allow-same-origin")
        expect(screen.queryByRole("link")).toBeNull()
        expect(openPreview).not.toHaveBeenCalled()
        fireEvent.click(header)
        const action = screen.getByRole("button", { name: "Open preview in editor" })
        expect(header).not.toContainElement(action)
        openPreview.mockRejectedValueOnce(new Error("not available"))
        await act(async () => fireEvent.click(action))
        expect(screen.getByRole("alert")).toBeVisible()
        await act(async () => fireEvent.click(action))
        expect(screen.queryByRole("alert")).toBeNull()
        expect(frame).not.toBeVisible()
        fireEvent.click(header)
        await act(async () => fireEvent.click(action))
        expect(openPreview).toHaveBeenCalledTimes(3)
        expect(openPreview).toHaveBeenLastCalledWith({ ...videoBridge.opening, previewId: "chart", versionId: "v2" })
    })

    it("keeps interactive HTML, local scripts and event handlers inside an opaque frame", () => {
        const preview = { framework: "html", title: "Chart", previewId: "chart", versionId: "v2" } as const
        const html = '<button onclick="update()">Go</button><script src="run.js"></script>'
        const script = { path: "run.js", content: 'function update(){document.body.textContent="</script><b>new</b>"}' }
        const inline = inlinePreview(preview, [{ path: "index.html", content: html }, script])
        const { container } = render(<PreviewCard preview={{ ...preview, inline }} />)
        expect(container.querySelector("script, [onclick], b")).toBeNull()
        const frame = container.querySelector("iframe")!
        expect(frame.getAttribute("sandbox")).toBe("allow-scripts")
        const page = new DOMParser().parseFromString(frame.srcdoc, "text/html")
        expect(page.querySelector("b, [onclick], [src]")).toBeNull()
        expect(JSON.parse(page.getElementById("payload")!.textContent!)).toMatchObject({ html, scripts: [script] })
        const policy = page.querySelector("meta[http-equiv]")!.getAttribute("content")
        expect(policy).toContain("default-src 'none'")
        expect(policy).toContain("form-action 'none'")
        expect(policy).not.toMatch(/https?:|allow-same-origin/)
    })

    it("isolates a historical passive HTML card from scripts, navigation and external resources", () => {
        const preview = { framework: "html", title: "Chart", previewId: "chart", versionId: "v1" } as const
        const html = [
            '<link rel="stylesheet" href="./style.css"><h2 onclick="x()">Chart</h2>',
            '<script src="run.js"></script><iframe src="https://example.invalid"></iframe>',
            '<a href="https://example.invalid">Link</a><form action="/post"><input autofocus></form>',
        ].join("")
        const inline = { kind: "html" as const, html, styles: [{ path: "style.css", content: "h2{color:green}" }] }
        render(<PreviewCard preview={{ ...preview, inline }} />)
        const frame = screen.getByTestId("preview-card").querySelector("iframe")!
        expect(frame).toHaveAttribute("title", preview.title)
        expect(frame).toHaveAttribute("sandbox", "")
        const doc = new DOMParser().parseFromString(frame.getAttribute("srcdoc")!, "text/html")
        expect(doc.querySelector("h2")?.textContent).toBe(preview.title)
        expect(doc.querySelector("script, iframe, link, [href], [onclick], [action], [autofocus]")).toBeNull()
        expect([...doc.querySelectorAll("style")].some((style) => style.textContent === "h2{color:green}")).toBe(true)
        const policy = doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content")
        expect(policy).toContain("default-src 'none'")
        expect(policy).not.toMatch(/https?:|script-src/)
        const header = screen.getByTestId("preview-header")
        expect(screen.getAllByRole("button")).toHaveLength(2)
        fireEvent.click(header)
        expect(screen.getByRole("button", { name: "Open preview in editor" })).toBeEnabled()
        expect(frame).not.toBeVisible()
        fireEvent.click(header)
        expect(screen.getAllByRole("button")).toHaveLength(2)
        expect(frame).toBeVisible()
    })

    it("styles scrollbars inside preview documents and keeps the card body out of scrolling", () => {
        const preview = { framework: "html", title: "Card", previewId: "card", versionId: "v1" } as const
        const tall = '<main style="height: 600px">Tall card</main>'
        for (const scripts of [[], [{ path: "run.js", content: "" }]]) {
            const { unmount } = render(
                <PreviewCard preview={{ ...preview, inline: { kind: "html" as const, html: tall, scripts } }} />,
            )
            const frame = screen.getByTestId("preview-card").querySelector("iframe")!
            const doc = new DOMParser().parseFromString(frame.getAttribute("srcdoc")!, "text/html")
            const style = [...doc.querySelectorAll("style")].map((node) => node.textContent).join("\n")
            expect(style).toContain("scrollbar-width:thin")
            expect(style).toContain("::-webkit-scrollbar-thumb")
            expect(frame.parentElement).toHaveClass("overflow-hidden")
            expect(frame.parentElement).not.toHaveClass("overflow-y-auto")
            unmount()
        }
    })

    it("never counts an unfinished separator as an edit while streaming a replacement", () => {
        const view = (patch: string, isLoading = true) => (
            <DiffEditRow isLoading={isLoading} patch={patch} path="sample.ts" startLineNumbers={[8]} />
        )
        const start = "------- SEARCH\r\nold\r\n"
        const { rerender } = render(view(`${start}====`))
        const diff = screen.getByTestId("diff-edit-scroll")
        expect(screen.getByText("-1")).toBeVisible()
        expect(screen.getByText("old").parentElement).toHaveTextContent("8-old")
        expect(diff).not.toHaveTextContent("====")
        const replacement = `${start}=======\r\nnew\r\n`
        for (const end of ["+++++++ REP", "+++++++ REPLACE"]) {
            rerender(view(`${replacement}${end}`, end.endsWith("REP")))
            expect(screen.getByText("+1")).toBeVisible()
            expect(screen.getByText("-1")).toBeVisible()
            expect(screen.getByText("new").parentElement).toHaveTextContent("8+new")
            expect(diff).not.toHaveTextContent(/SEARCH|REP|===/)
        }
    })

    it("keeps same-file edits independent through streaming, completion and a failed block", () => {
        const changes = Array.from({ length: 40 }, (_, i) => `+ line ${i}`).join("\n")
        const view = (isLoading: boolean) => (
            <DiffEditRow
                blockErrors={[undefined, "No matching lines"]}
                isLoading={isLoading}
                patch={[changes, "- old value\n+ replacement"]}
                path="sample.ts"
                startLineNumbers={[1, 80]}
            />
        )
        const { rerender } = render(view(true))
        expect(screen.getByText("line 39")).toBeVisible()
        fireEvent.click(screen.getByText("+40"))
        rerender(view(false))
        expect(screen.queryByText("line 39")).toBeNull()
        expect(screen.getByText(/old value/)).toBeVisible()
        fireEvent.click(screen.getByText("2"))
        expect(screen.queryByText(/old value/)).toBeNull()
        expect(screen.getByText("No matching lines")).toBeVisible()
        fireEvent.click(screen.getByText("+40"))
        expect(screen.getByText("line 39")).toBeVisible()
        expect(screen.queryByText(/old value/)).toBeNull()
    })

    it("retains real short divider lines in a historical block with longer markers", () => {
        const patch = ["<<<<<<<< SEARCH\n=======\n========\nready\n>>>>>>>> REPLACE"]
        render(<DiffEditRow patch={patch} path="sample.ts" startLineNumbers={[14]} />)
        fireEvent.click(screen.getByText("+1"))
        expect(screen.getByText("=======").parentElement).toHaveTextContent("14-=======")
        expect(screen.getByText("ready").parentElement).toHaveTextContent("14+ready")
        expect(screen.getByTestId("diff-edit-scroll")).not.toHaveTextContent(/SEARCH|REPLACE/)
    })
})

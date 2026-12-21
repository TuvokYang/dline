import type { FilesystemOperationPresentation } from "@shared/filesystem-operation"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { FilesystemOperationRow } from "@/components/chat/FilesystemOperationRow"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import MarkdownBlock from "../MarkdownBlock"

const mocks = vi.hoisted(() => ({
    ifFileExistsRelativePath: vi.fn(),
    openFileRelativePath: vi.fn(),
}))

vi.mock("@/context/ExtensionStateContext", () => ({
    useExtensionState: () => ({
        mode: "act",
        modeSwitch: undefined,
        stateRevision: 0,
    }),
}))

vi.mock("@/services/grpc-client", () => ({
    FileServiceClient: {
        ifFileExistsRelativePath: (req: { value: string }) => mocks.ifFileExistsRelativePath(req),
        openFileRelativePath: (req: { value: string }) => mocks.openFileRelativePath(req),
    },
}))

function renderMarkdown(markdown: string) {
    return render(
        <UiLanguageProvider language="en">
            <MarkdownBlock markdown={markdown} />
        </UiLanguageProvider>,
    )
}

describe("file operation links in chat", () => {
    const source = "@app:config/original file.json"
    const destination = "@tests:fixtures/copied file.json"
    const copy: FilesystemOperationPresentation = {
        operation: "copy",
        status: "completed",
        entryKind: "file",
        scope: "workspace",
        recursive: false,
        overwrite: false,
        destructive: false,
        source,
        destination,
    }

    it.each([
        [copy, [source, destination]],
        [{ ...copy, operation: "move" }, [destination]],
        [{ ...copy, operation: "rename" }, [destination]],
        [{ ...copy, status: "failed", entryKind: undefined }, [source]],
        [{ ...copy, operation: "move", status: "partial" }, [source]],
        [{ ...copy, status: "pending" }, []],
        [{ ...copy, status: "cancelled" }, []],
        [{ ...copy, entryKind: "directory" }, []],
    ] as const)("routes only the available paths for %o", async (presentation, targets) => {
        const opened: string[] = []
        mocks.ifFileExistsRelativePath.mockResolvedValue({ value: true })
        mocks.openFileRelativePath.mockImplementation(async ({ value }) => opened.push(value))
        const toggle = vi.fn()
        const view = (expanded: boolean) => (
            <FilesystemOperationRow isExpanded={expanded} onToggleExpand={toggle} presentation={presentation} />
        )
        const { container, rerender } = render(view(false))
        const links = screen.queryAllByRole("link")
        expect(links.map((node) => node.getAttribute("href"))).toEqual(targets)
        for (const link of links) fireEvent.click(link)
        await waitFor(() => expect(opened).toEqual(targets))
        expect(toggle).not.toHaveBeenCalled()
        rerender(view(true))
        const details = within(container.querySelector("dl")!)
        expect(details.queryAllByRole("link").map((node) => node.getAttribute("href"))).toEqual(targets)
    })

    it("keeps a model risk warning separate from the operation outcome and available paths", () => {
        const view = (status: FilesystemOperationPresentation["status"], isSafe?: boolean) => (
            <UiLanguageProvider language="en">
                <FilesystemOperationRow
                    isExpanded={status === "pending"}
                    onToggleExpand={vi.fn()}
                    presentation={{ ...copy, operation: "move", destructive: true, status, isSafe }}
                />
            </UiLanguageProvider>
        )
        const { rerender } = render(view("pending", false))
        expect(screen.getByRole("button", { expanded: true, name: /model flagged/i })).toBeVisible()
        expect(screen.queryByRole("link")).toBeNull()
        rerender(view("completed", false))
        expect(screen.getByRole("button", { expanded: false, name: /model flagged/i })).toBeVisible()
        expect(screen.getByRole("link")).toHaveAttribute("href", destination)
        for (const isSafe of [true, undefined]) {
            rerender(view("completed", isSafe))
            expect(screen.getByRole("button")).not.toHaveAccessibleName(/model flagged/i)
            expect(screen.getByRole("link")).toHaveAttribute("href", destination)
        }
    })

    it("explains a folded move failure and preserves the full code and source link in details", () => {
        const move = { ...copy, operation: "move", status: "failed", failureCode: "target_exists" } as const
        const view = (isExpanded: boolean, failureCode: string = move.failureCode) => (
            <UiLanguageProvider language="en">
                <FilesystemOperationRow
                    isExpanded={isExpanded}
                    onToggleExpand={vi.fn()}
                    presentation={{ ...move, failureCode }}
                />
            </UiLanguageProvider>
        )
        const { rerender } = render(view(false))
        const toggle = screen.getByRole("button", { expanded: false })
        expect(toggle).toHaveAccessibleDescription(/target.*exist/i)
        expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([source])
        rerender(view(true))
        expect(toggle).not.toHaveAttribute("aria-describedby")
        expect(screen.getByTestId("filesystem-operation")).toHaveTextContent(move.failureCode)
        rerender(view(false, "EBUSY"))
        expect(toggle).toHaveAccessibleDescription("EBUSY")
    })

    it("reports a missing historical source without opening the failed destination", async () => {
        mocks.ifFileExistsRelativePath.mockResolvedValue({ value: false })
        mocks.openFileRelativePath.mockClear()
        render(
            <FilesystemOperationRow isExpanded={false} onToggleExpand={vi.fn()} presentation={{ ...copy, status: "failed" }} />,
        )
        fireEvent.click(screen.getByRole("link", { name: source }))
        expect((await screen.findByRole("alert")).textContent).toContain(source)
        expect(mocks.openFileRelativePath).not.toHaveBeenCalled()
    })
})

describe("Markdown card media", () => {
    it("renders PNG and SVG only as images and keeps video playback user-controlled", () => {
        const png = "data:image/png;base64,iVBORw0KGgo="
        const svg = "data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22/%3E"
        const clips = ["data:video/webm;base64,GkXfow==", "data:video/mp4;base64,AAAAIGZ0eXA="]
        const { container } = renderMarkdown([png, svg, ...clips].map((src, i) => `![Item ${i}](${src})`).join("\n\n"))
        expect(screen.getAllByRole("img").map((image) => image.getAttribute("src"))).toEqual([png, svg])
        const players = Array.from(container.querySelectorAll("video"))
        expect(players.map((player) => player.getAttribute("src"))).toEqual(clips)
        for (const player of players) {
            expect(player.controls).toBe(true)
            expect(player.autoplay).toBe(false)
        }
        fireEvent.error(players[0])
        expect(screen.getByRole("status")).toHaveTextContent("Item 2")
        expect(players[1]).toBeInTheDocument()
    })

    it("waits for the closing fence and never inserts SVG or HTML markup into a card", () => {
        const partial = '```svg\n<svg width="12" height="12"><title>Sample</title></svg>'
        const { container, rerender } = renderMarkdown(partial)
        expect(screen.queryByRole("img")).toBeNull()
        expect(container.querySelector("pre")?.textContent).toContain("Sample")
        const full = [partial, "```", "", "<video controls></video>", "", "![Bad](data:text/html;base64,YQ==)"].join("\n")
        rerender(
            <UiLanguageProvider language="en">
                <MarkdownBlock markdown={full} />
            </UiLanguageProvider>,
        )
        expect(container.querySelector("video, iframe, script, svg title")).toBeNull()
        const image = screen.getByRole("img")
        expect(decodeURIComponent(image.getAttribute("src") ?? "")).toContain('<svg xmlns="http://www.w3.org/2000/svg"')
    })

    it("does not turn data links into navigation or auto-load external images", () => {
        const { container } = renderMarkdown("[link](data:image/png;base64,AAAA)\n\n![Remote](https://example.invalid/a.svg)")
        expect(container.querySelector('a[href^="data:"], img, video')).toBeNull()
        fireEvent.click(screen.getByRole("button", { name: "Load image" }))
        expect(screen.getByRole("img", { name: "Remote" })).toHaveAttribute("src", "https://example.invalid/a.svg")
    })
})

describe("MarkdownBlock local file links", () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mocks.ifFileExistsRelativePath.mockResolvedValue({ value: true })
        mocks.openFileRelativePath.mockResolvedValue({})
    })

    it.each([
        {
            name: "Windows file:// URI with #L line fragment",
            markdown: "[opencode.ts](file:///e:/workspace/vscode/dline/src/core/api/providers/opencode.ts#L104)",
            label: "opencode.ts",
            expectedValue: "e:/workspace/vscode/dline/src/core/api/providers/opencode.ts:104",
        },
        {
            name: "Windows file:// URI with percent-encoded colon, spaces, and #L range",
            markdown: "[my file](file:///e%3A/My%20Repo/src/a%20b.ts#L66-L105)",
            label: "my file",
            expectedValue: "e:/My Repo/src/a b.ts:66",
        },
        {
            name: "file://localhost POSIX URI with line and column fragment",
            markdown: "[app.ts](file://localhost/Users/alice/repo/src/app.ts#L12C4)",
            label: "app.ts",
            expectedValue: "/Users/alice/repo/src/app.ts:12",
        },
        {
            name: "UNC file:// URI with line fragment",
            markdown: "[share.ts](file://fileserver/share/repo/share.ts#L8)",
            label: "share.ts",
            expectedValue: "\\\\fileserver\\share\\repo\\share.ts:8",
        },
        {
            name: "raw Windows absolute path with #L fragment",
            markdown: "[notes.md](E:/repo/notes.md#L42)",
            label: "notes.md",
            expectedValue: "E:/repo/notes.md:42",
        },
        {
            name: "raw Windows absolute path with :line:col suffix",
            markdown: "[index.md](E:/repo/index.md:42:7)",
            label: "index.md",
            expectedValue: "E:/repo/index.md:42",
        },
    ])("opens $name at the resolved path and line", async ({ markdown, label, expectedValue }) => {
        renderMarkdown(markdown)

        const link = screen.getByRole("link", { name: label })
        expect(link.getAttribute("href")).toBe(expectedValue)

        fireEvent.click(link)

        await waitFor(() => {
            expect(mocks.ifFileExistsRelativePath).toHaveBeenCalledWith(expect.objectContaining({ value: expectedValue }))
            expect(mocks.openFileRelativePath).toHaveBeenCalledWith(expect.objectContaining({ value: expectedValue }))
        })
    })

    it("makes a confirmed inline path a text link and keeps an explicit destination authoritative", async () => {
        renderMarkdown("`config/local.json` and [`config/sample.json`](docs/setup.md)")
        const path = await screen.findByRole("link", { name: "config/local.json" })
        const explicit = screen.getByRole("link", { name: "config/sample.json" })
        expect(screen.getAllByRole("link")).toHaveLength(2)
        expect(screen.queryByRole("button")).toBeNull()
        fireEvent.click(path)
        fireEvent.click(explicit)
        expect(mocks.openFileRelativePath.mock.calls.map(([request]) => request.value)).toEqual([
            "config/local.json",
            "docs/setup.md",
        ])
    })

    it("opens project-relative links carrying #L line ranges", async () => {
        renderMarkdown("[opencode.ts](src/core/api/providers/opencode.ts#L104-L120)")

        const link = screen.getByRole("link", { name: "opencode.ts" })
        expect(link.getAttribute("href")).toBe("src/core/api/providers/opencode.ts#L104-L120")

        fireEvent.click(link)

        await waitFor(() => {
            expect(mocks.openFileRelativePath).toHaveBeenCalledWith(
                expect.objectContaining({ value: "src/core/api/providers/opencode.ts#L104-L120" }),
            )
        })
    })

    it("surfaces an alert instead of opening when an absolute file:// target is absent", async () => {
        mocks.ifFileExistsRelativePath.mockResolvedValue({ value: false })
        renderMarkdown("[missing.ts](file:///e:/repo/missing.ts#L9)")

        fireEvent.click(screen.getByRole("link", { name: "missing.ts" }))

        const alert = await screen.findByRole("alert")
        expect(alert.textContent).toContain("e:/repo/missing.ts:9")
        expect(mocks.openFileRelativePath).not.toHaveBeenCalled()
    })

    it("strips unsafe schemes and leaves external https links untouched", () => {
        renderMarkdown("[bad](javascript:alert(1)) [docs](https://example.com/guide#L10)")

        const badLink = screen.getByText("bad").closest("a")
        expect(badLink?.getAttribute("href")).toBe("")
        if (badLink) {
            fireEvent.click(badLink)
        }

        const externalLink = screen.getByRole("link", { name: "docs" })
        expect(externalLink.getAttribute("href")).toBe("https://example.com/guide#L10")
        externalLink.addEventListener("click", (event) => event.preventDefault())
        fireEvent.click(externalLink)

        expect(mocks.ifFileExistsRelativePath).not.toHaveBeenCalled()
        expect(mocks.openFileRelativePath).not.toHaveBeenCalled()
    })
})

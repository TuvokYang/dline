// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { FileServiceClient } from "@/services/grpc-client"
import MarkdownBlock from "./MarkdownBlock"

vi.mock("@/services/grpc-client", () => ({
    FileServiceClient: {
        openFileRelativePath: vi.fn(async () => ({})),
        ifFileExistsRelativePath: vi.fn(async () => ({ value: false })),
    },
}))

vi.mock("@/context/ExtensionStateContext", () => ({
    useExtensionState: () => ({ mode: "act", stateRevision: 1, modeSwitch: undefined }),
}))

vi.mock("@/components/chat/mode-switch/useModeSwitch", () => ({
    useModeSwitch: () => ({ isSwitchPending: false, requestSwitch: vi.fn() }),
}))

// Blocks jsdom's default navigation (which prints a "Not implemented" diagnostic)
// while still letting the React click handler run. Production external links
// must keep their default browser behavior.
//
// Use this only on links that are *not* local files. This listener sits on the
// element, so it runs in the target phase, before React's delegated handler at
// the container. A local-file link reads `event.defaultPrevented` to yield to
// callers that already handled the click, so preventing here would cancel the
// very open such a test wants to observe. Local links call `preventDefault`
// themselves and therefore need no guard.
function blockNavigation(link: HTMLElement): void {
    link.addEventListener("click", (event) => event.preventDefault(), { once: true })
}

describe("MarkdownBlock links", () => {
    // Both file-service calls are reset here so a test never inherits another
    // test's queued results or call history. The defaults say "the file exists
    // and opening it succeeds"; a test that needs a missing file queues
    // `mockResolvedValueOnce({ value: false })` for itself.
    beforeEach(() => {
        vi.mocked(FileServiceClient.openFileRelativePath).mockReset()
        vi.mocked(FileServiceClient.openFileRelativePath).mockResolvedValue({})
        vi.mocked(FileServiceClient.ifFileExistsRelativePath).mockReset()
        vi.mocked(FileServiceClient.ifFileExistsRelativePath).mockResolvedValue({ value: true })
    })

    it("opens a project-relative PNG link and strips trailing bidi controls", () => {
        const filePath = "test-results/runtime/test-failed-1.png"
        render(<MarkdownBlock markdown={`[${filePath}](${filePath}\u200e)`} />)

        fireEvent.click(screen.getByRole("link", { name: filePath }))

        expect(FileServiceClient.openFileRelativePath).toHaveBeenCalledOnce()
        expect(FileServiceClient.openFileRelativePath).toHaveBeenCalledWith(expect.objectContaining({ value: filePath }))
    })

    it.each([
        "@dline-web:app/backend/main.ts",
        "@dline-web:app/backend/main.ts:31",
        "@dline web:app/main.ts",
        "@/workspaces/dline-web:app/main.ts",
        "src/main.ts:31",
    ])("offers inline code %s as a file link and opens it unchanged", async (filePath) => {
        vi.mocked(FileServiceClient.ifFileExistsRelativePath).mockResolvedValueOnce({ value: true } as never)
        render(<MarkdownBlock markdown={`See \`${filePath}\``} />)

        fireEvent.click(await screen.findByRole("button", { name: filePath }))

        expect(FileServiceClient.ifFileExistsRelativePath).toHaveBeenCalledWith(expect.objectContaining({ value: filePath }))
        expect(FileServiceClient.openFileRelativePath).toHaveBeenCalledWith(expect.objectContaining({ value: filePath }))
    })

    it("decodes percent-encoded project-relative paths before opening", () => {
        render(<MarkdownBlock markdown="[screenshot](test-results/foo%20bar.png)" />)

        fireEvent.click(screen.getByRole("link", { name: "screenshot" }))

        expect(FileServiceClient.openFileRelativePath).toHaveBeenCalledWith(
            expect.objectContaining({ value: "test-results/foo bar.png" }),
        )
    })

    it("draws an entity link as the command a sent row ran only when the row opts in", () => {
        const markdown = "[/compact](#dline-entity/command/%2Fcompact) now"
        const { container } = render(<MarkdownBlock markdown={markdown} submittedEntities />)

        expect(screen.queryByRole("link", { name: "/compact" })).toBeNull()
    })

    // Model output is Markdown too; a link it writes must not pass for a command the user ran.
    it("keeps an entity link in other Markdown an ordinary link", () => {
        const { container } = render(<MarkdownBlock markdown="[/compact](#dline-entity/command/%2Fcompact)" />)

        expect(container.querySelector(".mention-context-highlight-with-shadow")).toBeNull()
        expect(screen.getByRole("link", { name: "/compact" })).toBeInTheDocument()
    })

    it("treats a POSIX root as a local file and keeps its href intact", async () => {
        render(<MarkdownBlock markdown="[abs](/abs/path.png)" />)

        const link = screen.getByRole("link", { name: "abs" })
        expect(link).toHaveAttribute("href", "/abs/path.png")
        fireEvent.click(link)

        await waitFor(() =>
            expect(FileServiceClient.openFileRelativePath).toHaveBeenCalledWith(
                expect.objectContaining({ value: "/abs/path.png" }),
            ),
        )
    })

    it("opens a Windows drive path and positions the editor on its line", async () => {
        const filePath = "E:/workspace/vscode/dline/.memory-bank/workstreams/index.md:9820"
        render(<MarkdownBlock markdown={`[index](${filePath})`} />)

        const link = screen.getByRole("link", { name: "index" })
        fireEvent.click(link)

        await waitFor(() =>
            expect(FileServiceClient.openFileRelativePath).toHaveBeenCalledWith(
                expect.objectContaining({ value: "E:/workspace/vscode/dline/.memory-bank/workstreams/index.md:9820" }),
            ),
        )
    })

    it("keeps the href of a drive path so the link is not blanked by the URL sanitizer", () => {
        render(<MarkdownBlock markdown="[win](<C:/screenshots/x.png>)" />)

        const link = screen.getByText("win").closest("a")
        expect(link?.getAttribute("href")).toBe("C:/screenshots/x.png")
    })

    it.each([
        ["a POSIX path", "[doc](/repo/docs/guide.md)", "/repo/docs/guide.md"],
        ["a POSIX path with a line", "[doc](/repo/docs/guide.md:42)", "/repo/docs/guide.md:42"],
        // CommonMark consumes one escape level inside a link destination, so a UNC
        // destination has to keep every backslash doubled in the source to arrive
        // as `\\server\share\notes.md`. That is a property of the Markdown, not of
        // the link handling under test.
        ["a UNC path", String.raw`[doc](\\\\server\\share\\notes.md)`, String.raw`\\server\share\notes.md`],
    ])("opens %s", async (_label, markdown, expected) => {
        render(<MarkdownBlock markdown={markdown} />)

        const link = screen.getByRole("link", { name: "doc" })
        fireEvent.click(link)

        await waitFor(() =>
            expect(FileServiceClient.openFileRelativePath).toHaveBeenCalledWith(expect.objectContaining({ value: expected })),
        )
    })

    it("positions on the line of a :line:column suffix", async () => {
        render(<MarkdownBlock markdown="[doc](E:/repo/notes.md:127:9)" />)

        const link = screen.getByRole("link", { name: "doc" })
        fireEvent.click(link)

        await waitFor(() =>
            expect(FileServiceClient.openFileRelativePath).toHaveBeenCalledWith(
                expect.objectContaining({ value: "E:/repo/notes.md:127" }),
            ),
        )
    })

    it("reports a visible notice instead of opening an absolute path that does not exist", async () => {
        vi.mocked(FileServiceClient.ifFileExistsRelativePath).mockResolvedValueOnce({ value: false } as never)
        render(<MarkdownBlock markdown="[gone](E:/repo/missing.md:12)" />)

        const link = screen.getByRole("link", { name: "gone" })
        fireEvent.click(link)

        expect(await screen.findByRole("alert")).toHaveTextContent("E:/repo/missing.md:12")
        expect(FileServiceClient.openFileRelativePath).not.toHaveBeenCalled()
    })

    it("reports a notice when the host refuses to open the file", async () => {
        vi.mocked(FileServiceClient.openFileRelativePath).mockRejectedValueOnce(new Error("denied"))
        render(<MarkdownBlock markdown="[doc](E:/repo/secret.md)" />)

        const link = screen.getByRole("link", { name: "doc" })
        fireEvent.click(link)

        expect(await screen.findByRole("alert")).toHaveTextContent("E:/repo/secret.md")
    })

    it("does not treat a protocol-relative URL as a local file", () => {
        render(<MarkdownBlock markdown="[cdn](//cdn.example.com/app.js)" />)

        const link = screen.getByRole("link", { name: "cdn" })
        blockNavigation(link)
        fireEvent.click(link)

        expect(FileServiceClient.ifFileExistsRelativePath).not.toHaveBeenCalled()
        expect(FileServiceClient.openFileRelativePath).not.toHaveBeenCalled()
    })

    it("keeps hash anchors as plain links", () => {
        render(<MarkdownBlock markdown="[anchor](#summary)" />)

        const link = screen.getByRole("link", { name: "anchor" })
        blockNavigation(link)
        fireEvent.click(link)

        expect(FileServiceClient.openFileRelativePath).not.toHaveBeenCalled()
    })

    it("keeps external HTTPS links as browser links", () => {
        render(<MarkdownBlock markdown="[Dline](https://example.com/docs)" />)

        const link = screen.getByRole("link", { name: "Dline" })
        expect(link).toHaveAttribute("href", "https://example.com/docs")
        blockNavigation(link)
        fireEvent.click(link)

        expect(FileServiceClient.openFileRelativePath).not.toHaveBeenCalled()
    })

    it("renders a bare HTTPS URL as one non-nested link", () => {
        const { container } = render(<MarkdownBlock markdown="Read https://example.com/docs for details." />)

        const links = screen.getAllByRole("link", { name: "https://example.com/docs" })
        expect(links).toHaveLength(1)
        expect(links[0]).toHaveAttribute("href", "https://example.com/docs")
        expect(container.querySelector("a a")).toBeNull()
    })
})

describe("MarkdownBlock Act Mode content model", () => {
    it("keeps the interactive Act Mode hint inside valid phrasing content", () => {
        const { container } = render(<MarkdownBlock markdown="Please switch to Act Mode to continue." />)

        const control = screen.getByRole("button", { name: /Act Mode/ })
        expect(control.tagName).toBe("SPAN")
        expect(control.querySelector("div")).toBeNull()
        expect(control.closest("p")).not.toBeNull()
        expect(container.querySelector("p div")).toBeNull()
    })
})

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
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

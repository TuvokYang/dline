import type { McpDisplayMode } from "@shared/McpDisplayMode"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, expect, it, vi } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import McpResponseDisplay from "../chat-display/McpResponseDisplay"
import { McpResponseModes } from "../chat-display/McpResponseModes"

const state = vi.hoisted(() => ({ mcpResponsesCollapsed: false, mcpDisplayMode: "plain" as McpDisplayMode }))
const settings = vi.hoisted(() => vi.fn())
const checkImage = vi.hoisted(() => vi.fn())
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => state }))
vi.mock("@/components/settings/ApiOptions", () => ({ DropdownContainer: "div" }))
vi.mock("@/components/settings/utils/settingsHandlers", () => ({ updateSetting: settings }))
vi.mock("@/services/grpc-client", () => ({ WebServiceClient: { checkIsImageUrl: checkImage }, FileServiceClient: {} }))
vi.mock("@/config/platform.config", () => ({ PLATFORM_CONFIG: { type: 0 }, PlatformType: { VSCODE: 0 } }))

beforeEach(() => {
    state.mcpDisplayMode = "plain"
    state.mcpResponsesCollapsed = false
    vi.clearAllMocks()
})

it("keeps a long embedded response selectable and copies every character without folding the result", async () => {
    const user = userEvent.setup()
    const raw = `first\n\ndata:image/png;base64,${"AB+/".repeat(32768)}YQ==\n\nlast  \n`
    render(<McpResponseDisplay embedded responseText={raw} />)
    await user.selectOptions(screen.getByRole("combobox"), "plain")
    const body = screen.getByTestId("mcp-response-content")
    expect(body.textContent?.length).toBe(raw.length)
    expect(body.textContent).toBe(raw)
    expect(getComputedStyle(body).overflowY).toBe("auto")
    expect(getComputedStyle(body).userSelect).toBe("text")
    await user.click(within(screen.getByTestId("mcp-response-header")).getByRole("button", { name: /copy|复制/i }))
    expect(await navigator.clipboard.readText()).toBe(raw)
    expect(screen.getByTestId("mcp-response-toggle").getAttribute("aria-expanded")).toBe("true")
    expect(checkImage).not.toHaveBeenCalled()
})

it("copies the source of a standalone Markdown result after expanding it", async () => {
    const user = userEvent.setup()
    state.mcpResponsesCollapsed = true
    const raw = "## Summary\n\n**ready**"
    render(<McpResponseDisplay responseText={raw} />)
    expect(screen.queryByTestId("mcp-response-content")).toBeNull()
    await user.click(screen.getByTestId("mcp-response-toggle"))
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Summary")
    await user.click(screen.getByRole("button", { name: /copy|复制/i }))
    expect(await navigator.clipboard.readText()).toBe(raw)
})

const imageUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"

it("renders mixed inline images and Markdown without probing external links or loading remote images", async () => {
    const raw = `## Preview\n\n${imageUrl}\n\n![inline](${imageUrl})\n\n![remote](https://example.test/file.png)`
    render(<McpResponseDisplay responseText={raw} />)
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Preview")
    expect(screen.getAllByAltText("").map((image) => image.getAttribute("src"))).toEqual([imageUrl, imageUrl])
    expect(document.querySelector('img[src^="https:"]')).toBeNull()
    expect(checkImage).not.toHaveBeenCalled()
    expect(settings).not.toHaveBeenCalled()
})

it("keeps JSON literal by default and supports manually rendering and restoring the same response", async () => {
    const user = userEvent.setup()
    const raw = '{"message":"**not formatting**"}'
    const view = render(<McpResponseDisplay responseText={raw} />)
    const body = screen.getByTestId("mcp-response-content")
    const mode = screen.getByRole("combobox")
    expect(body.textContent).toBe(raw)
    await user.selectOptions(mode, "markdown")
    expect(body.querySelector("strong")?.textContent).toBe("not formatting")
    view.rerender(<McpResponseDisplay responseText={imageUrl} />)
    expect(mode).toHaveValue("markdown")
    expect(body.querySelector("img")).toBeNull()
    await user.selectOptions(mode, "rich")
    expect((await screen.findByAltText("")).getAttribute("src")).toBe(imageUrl)
    await user.selectOptions(mode, "auto")
    view.rerender(<McpResponseDisplay responseText={raw} />)
    expect(body.textContent).toBe(raw)
    expect(settings).not.toHaveBeenCalled()
})

it("scopes overrides by opening and request across folds, locale changes and remounts", async () => {
    const user = userEvent.setup()
    const tree = (opening: string, showFirst: boolean, language: "en" | "zh-CN") => (
        <UiLanguageProvider language={language}>
            <McpResponseModes opening={opening}>
                {showFirst && <McpResponseDisplay embedded responseText={imageUrl} rowTs={1} />}
                <McpResponseDisplay responseText={imageUrl} rowTs={2} />
            </McpResponseModes>
        </UiLanguageProvider>
    )
    const view = render(tree("first", true, "en"))
    const [first, second] = screen.getAllByRole("combobox")
    expect(first).toHaveValue("auto")
    await user.selectOptions(first, "plain")
    expect(second).toHaveValue("auto")
    expect(screen.getAllByAltText("")).toHaveLength(1)
    expect(settings).not.toHaveBeenCalled()
    const toggle = screen.getAllByTestId("mcp-response-toggle")[0]
    await user.click(toggle)
    await user.click(toggle)
    expect(screen.getAllByRole("combobox")[0]).toHaveValue("plain")
    view.rerender(tree("first", false, "en"))
    view.rerender(tree("first", true, "zh-CN"))
    const controls = screen.getAllByRole("combobox", { name: "响应显示模式" })
    expect(controls[0]).toHaveValue("plain")
    expect(within(controls[1]).getByRole("option", { name: "自动（富内容）" })).toHaveValue("auto")
    view.rerender(tree("second", true, "zh-CN"))
    expect(screen.getAllByRole("combobox")[0]).toHaveValue("auto")
    expect(screen.getAllByAltText("")).toHaveLength(2)
})

it("uses the configured fallback only for unrecognized content", () => {
    state.mcpDisplayMode = "markdown"
    const view = render(<McpResponseDisplay responseText="ordinary text" />)
    expect(screen.getByTestId("mcp-response-content").querySelector("p")?.textContent).toBe("ordinary text")
    view.rerender(<McpResponseDisplay responseText={imageUrl} />)
    expect(screen.getByAltText("").getAttribute("src")).toBe(imageUrl)
})

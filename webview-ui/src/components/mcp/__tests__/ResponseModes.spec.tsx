import type { McpDisplayMode } from "@shared/McpDisplayMode"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeEach, expect, it, vi } from "vitest"
import McpResponseDisplay from "../chat-display/McpResponseDisplay"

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
    state.mcpDisplayMode = "markdown"
    state.mcpResponsesCollapsed = true
    const raw = "## Summary\n\n**ready**"
    render(<McpResponseDisplay responseText={raw} />)
    expect(screen.queryByTestId("mcp-response-content")).toBeNull()
    await user.click(screen.getByTestId("mcp-response-toggle"))
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Summary")
    await user.click(screen.getByRole("button", { name: /copy|复制/i }))
    expect(await navigator.clipboard.readText()).toBe(raw)
})

it("keeps the full inline image URL in rich mode", async () => {
    state.mcpDisplayMode = "rich"
    const url = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"
    render(<McpResponseDisplay responseText={url} />)
    const image = await screen.findByAltText("")
    expect(image.getAttribute("src")).toBe(url)
    expect(checkImage).not.toHaveBeenCalled()
})

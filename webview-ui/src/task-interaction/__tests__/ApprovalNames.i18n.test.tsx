import type { UiLanguage } from "@shared/UiLanguage"
import { fireEvent, render, screen, within } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { translateUi } from "@/i18n/messages"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { ApprovalRenderer } from "../renderers/PresentationRenderers"

// A distinct product fixture catches literals in either locale, even when the normal build looks correct.
const appName = vi.hoisted(() => "Test Editor")
vi.mock("@shared/brand/product", () => ({ appName }))
vi.mock("@/config/platform.config", () => ({
    PLATFORM_CONFIG: { type: 0, postMessage: vi.fn() },
    PlatformType: { VSCODE: 0 },
}))

it("uses the product name rather than the marketplace title and preserves the request across language changes", () => {
    const path = "src/Dline/{appName}/test.ts"
    const message = { type: "ask", ask: "tool", ts: 1, text: JSON.stringify({ tool: "readFile", path }) } as const
    const card = (language: UiLanguage) => (
        <UiLanguageProvider language={language}>
            <ApprovalRenderer message={message} onSelectionChange={vi.fn()} selection={[]} />
        </UiLanguageProvider>
    )
    const { rerender } = render(card("en"))
    const approval = within(screen.getByTestId("tool-approval-summary"))
    const toggle = approval.getByRole("button", { name: /^Test Editor / })
    expect(approval.getByText(path)).toBeVisible()
    const initial = toggle.textContent
    fireEvent.click(toggle)
    rerender(card("zh-CN"))
    expect(toggle).toHaveAccessibleName(/^Test Editor /)
    expect(toggle.textContent).not.toBe(initial)
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    rerender(card("en"))
    expect(toggle.textContent).toBe(initial)
    fireEvent.click(toggle)
    expect(approval.getByText(path)).toBeVisible()
})

it.each(["en", "zh-CN"] as const)("keeps the product name separate from %s tool arguments", (language) => {
    const server = "Dline-{appName}"
    const title = translateUi(language, "chatRows.header.readFile", { ask: true })
    expect(title).toBe(translateUi(language, "chatInput.approval.readFile"))
    expect(title).toContain(appName)
    expect(translateUi(language, "chatRows.header.readFile", { ask: false })).not.toContain(appName)
    const mcp = translateUi(language, "chatInput.approval.mcpTool", { server })
    expect(mcp).toContain(appName)
    expect(mcp).toContain(server)
    expect(translateUi(language, "chatRows.subagent.title", { phase: "approval", count: 2 })).toContain(appName)
    expect(translateUi(language, "chatRows.shellIntegration.warning", { timeout: "wait", profile: "profile" })).toContain(appName)
})

it.each([
    ["dline", "Dline"],
    ["dline-insiders", "Dline (Insiders)"],
    ["dline-main", "Dline (Stable)"],
])("keeps the same in-app name in the %s distribution", async (name, displayName) => {
    vi.resetModules()
    vi.doUnmock("@shared/brand/product")
    vi.doMock("../../../../package.json", () => ({ name, displayName }))
    try {
        const { translateUi: translate } = await import("@/i18n/messages")
        for (const language of ["en", "zh-CN"] as const) {
            expect(translate(language, "chatRows.header.readFile", { ask: true })).toMatch(/^Dline [^（(]/)
            expect(translate(language, "chatInput.approval.command")).toMatch(/^Dline [^（(]/)
        }
    } finally {
        vi.doUnmock("../../../../package.json")
    }
})

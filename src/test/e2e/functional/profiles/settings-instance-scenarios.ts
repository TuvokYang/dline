import { readFile } from "node:fs/promises"
import * as path from "node:path"
import { E2ETestHelper } from "@e2e/utils/helpers"
import type { MultiInstanceSurface } from "@e2e/utils/multi-instance"
import { expect } from "@playwright/test"

const shortcuts = { enter: "Enter", ctrlEnter: "Ctrl + Enter", shiftEnter: "Shift + Enter" } as const
type Shortcut = keyof typeof shortcuts

interface StoredSettings {
    chatInputSendShortcut?: string
    terminalOutputLineLimit?: number
}

export async function readSettings(dlineDir: string): Promise<StoredSettings> {
    return JSON.parse(await readFile(path.join(dlineDir, "data", "settings", "settings.json"), "utf8")) as StoredSettings
}

function shortcutControl(surface: MultiInstanceSurface) {
    return surface.sidebar.locator("#chat-input-send-shortcut")
}

export async function openGeneral(surface: MultiInstanceSurface): Promise<void> {
    await surface.sidebar.getByTestId("tab-general").click()
    await expect(shortcutControl(surface)).toBeVisible()
}

export async function expectShortcut(surface: MultiInstanceSurface, expected: Shortcut): Promise<void> {
    const dropdown = shortcutControl(surface)
    await expect
        .poll(() => dropdown.evaluate((element) => (element as HTMLSelectElement).value), { timeout: 5_000 })
        .toBe(expected)
}

export async function changeShortcut(surface: MultiInstanceSurface, value: Shortcut): Promise<void> {
    await shortcutControl(surface).click()
    await surface.sidebar.getByRole("option", { name: shortcuts[value], exact: true }).click()
    await expectShortcut(surface, value)
}

async function setTerminalLimit(surface: MultiInstanceSurface, value: string): Promise<void> {
    const slider = surface.sidebar.locator("#terminal-output-limit")
    await slider.evaluate((element) => {
        const input = element as HTMLElement & { __e2eChangeValues?: string[] }
        input.__e2eChangeValues = []
        input.addEventListener("change", () => {
            input.__e2eChangeValues?.push((input as unknown as HTMLInputElement).value)
        })
    })
    const { min, step } = await slider.evaluate((element) => {
        const input = element as HTMLInputElement
        return { min: Number(input.min), step: Number(input.step) }
    })
    const steps = (Number(value) - min) / step
    if (!Number.isSafeInteger(steps) || steps < 0) throw new Error(`Invalid terminal output limit test value: ${value}`)
    await slider.focus()
    await slider.press("Home")
    for (let index = 0; index < steps; index++) await slider.press("ArrowRight")
    await expect(slider).toHaveValue(value)
    await expect
        .poll(() =>
            slider.evaluate((element) => (element as HTMLElement & { __e2eChangeValues?: string[] }).__e2eChangeValues ?? []),
        )
        .toContain(value)
}

export async function checkSettingsConvergence(
    dlineDir: string,
    a: MultiInstanceSurface,
    b: MultiInstanceSurface,
): Promise<void> {
    await Promise.all([openGeneral(a), openGeneral(b)])
    await expectShortcut(b, "enter")
    await changeShortcut(a, "ctrlEnter")
    await expect.poll(async () => (await readSettings(dlineDir)).chatInputSendShortcut, { timeout: 10_000 }).toBe("ctrlEnter")
    await expectShortcut(b, "ctrlEnter")
}

export async function checkSettingsMerge(dlineDir: string, a: MultiInstanceSurface, b: MultiInstanceSurface): Promise<void> {
    await E2ETestHelper.dismissWorkbenchHover(b.page)
    await b.sidebar.getByTestId("tab-terminal").click()
    await expect(b.sidebar.locator("#terminal-output-limit")).toBeVisible()
    await changeShortcut(a, "shiftEnter")
    await expect.poll(async () => (await readSettings(dlineDir)).chatInputSendShortcut, { timeout: 10_000 }).toBe("shiftEnter")
    await setTerminalLimit(b, "900")
    await expect
        .poll(() => readSettings(dlineDir), { timeout: 10_000 })
        .toMatchObject({
            chatInputSendShortcut: "shiftEnter",
            terminalOutputLineLimit: 900,
        })
}

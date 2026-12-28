import { mkdir, readFile, writeFile } from "node:fs/promises"
import * as path from "node:path"
import { E2E_PROFILE_NAMES } from "@e2e/utils/api-profile"
import { e2e } from "@e2e/utils/helpers"
import { quitElectronHost } from "@e2e/utils/host-lifecycle"
import { MultiInstanceLauncher, type MultiInstanceSurface } from "@e2e/utils/multi-instance"
import { expect } from "@playwright/test"
import {
    changeShortcut,
    checkSettingsConvergence,
    checkSettingsMerge,
    expectShortcut,
    openGeneral,
    readSettings,
} from "./settings-instance-scenarios"

interface StoredProfile {
    id: string
    name: string
}

async function readProfiles(dlineDir: string): Promise<StoredProfile[]> {
    return JSON.parse(await readFile(path.join(dlineDir, "data", "settings", "api_profiles.json"), "utf8")) as StoredProfile[]
}

async function openApiSettings(surface: MultiInstanceSurface): Promise<void> {
    await surface.page.getByRole("button", { name: "Settings", exact: true }).click()
    await expect(surface.sidebar.getByRole("heading", { name: "Model Configuration" })).toBeVisible()
}

function profileNameInput(surface: MultiInstanceSurface, profileName: string) {
    return surface.sidebar.locator(`input[value=${JSON.stringify(profileName)}]`)
}

async function enterManageMode(surface: MultiInstanceSurface): Promise<void> {
    const manageButton = surface.sidebar.getByRole("button", { name: "Manage profiles" })
    if (await manageButton.isVisible().catch(() => false)) await manageButton.click()
    await expect(surface.sidebar.getByRole("button", { name: "Done managing profiles" })).toBeVisible()
}

async function renameProfile(surface: MultiInstanceSurface, currentName: string, nextName: string): Promise<void> {
    const input = profileNameInput(surface, currentName)
    await expect(input).toBeVisible()
    await input.fill(nextName)
    await input.blur()
}

async function profileCardNames(surface: MultiInstanceSurface): Promise<string[]> {
    return surface.sidebar
        .getByRole("button", { name: /^Reorder / })
        .evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label")?.replace(/^Reorder /, "") ?? ""))
}

async function expectProfileOrder(surface: MultiInstanceSurface, expectedNames: readonly string[]): Promise<void> {
    await expect.poll(() => profileCardNames(surface)).toEqual(expectedNames)
}

async function expectResponsiveProfileLayout(surface: MultiInstanceSurface): Promise<void> {
    for (const width of [320, 480, 700]) {
        await surface.page.setViewportSize({ width, height: 800 })
        const metrics = await surface.sidebar.evaluate(() => ({
            clientWidth: document.documentElement.clientWidth,
            scrollWidth: document.documentElement.scrollWidth,
        }))
        expect(metrics.scrollWidth, `Profile settings should not overflow horizontally at ${width}px`).toBeLessThanOrEqual(
            metrics.clientWidth + 1,
        )
    }

    const scaledMetrics = await surface.sidebar.evaluate(() => {
        const root = document.documentElement
        const previous = root.style.getPropertyValue("--vscode-font-size")
        const priority = root.style.getPropertyPriority("--vscode-font-size")
        try {
            root.style.setProperty("--vscode-font-size", "16px")
            return { clientWidth: root.clientWidth, scrollWidth: root.scrollWidth }
        } finally {
            if (previous) root.style.setProperty("--vscode-font-size", previous, priority)
            else root.style.removeProperty("--vscode-font-size")
        }
    })
    expect(scaledMetrics.scrollWidth, "Profile settings should not overflow at 16px UI font size").toBeLessThanOrEqual(
        scaledMetrics.clientWidth + 1,
    )
}

/**
 * Switch the color theme through this instance's user settings.
 *
 * The Color Theme picker is a QuickInput that closes when its window loses OS focus, and a display
 * without a window manager (CI xvfb) never grants focus to a second VS Code process, so the picker
 * cannot drive a multi-instance test. The setting reaches the same workbench theme service and
 * Webview theme-kind propagation that this test asserts. The setting takes the theme's settings
 * ID, which for built-in themes differs from the picker label (for example `Default High Contrast`
 * is shown as `Dark High Contrast`).
 */
async function selectColorTheme(surface: MultiInstanceSurface, themeSettingsId: string, themeKind: string): Promise<void> {
    const settingsDirectory = path.join(surface.userDataDir, "User")
    const settingsPath = path.join(settingsDirectory, "settings.json")
    const settings = await readFile(settingsPath, "utf8").then(
        (raw) => JSON.parse(raw) as Record<string, unknown>,
        (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return {}
            throw error
        },
    )
    await mkdir(settingsDirectory, { recursive: true })
    await writeFile(
        settingsPath,
        `${JSON.stringify({ ...settings, "workbench.colorTheme": themeSettingsId }, null, "\t")}\n`,
        "utf8",
    )
    await expect.poll(() => surface.sidebar.locator("body").getAttribute("data-vscode-theme-kind")).toBe(themeKind)
}

async function closeInstance(surface: MultiInstanceSurface): Promise<void> {
    const process = surface.app.process()
    await quitElectronHost(surface.app)
    expect(process.exitCode).toBe(0)
}

e2e(
    "Settings and Profile Catalog converge across VS Code instances and persist on restart",
    async ({ dlineDir, dlineDocsDir, extensionsDir, server, workspaceDir }, testInfo) => {
        e2e.setTimeout(240_000)
        const launcher = new MultiInstanceLauncher({
            dlineDir,
            dlineDocsDir,
            extensionsDir,
            server,
            testInfo,
            workspaceDir,
        })
        try {
            const instanceA = await launcher.launch("profile-instance-a")
            const instanceB = await launcher.launch("profile-instance-b")
            await Promise.all([openApiSettings(instanceA), openApiSettings(instanceB)])
            await e2e.step("Apply a committed setting to the already-open second instance", () =>
                checkSettingsConvergence(dlineDir, instanceA, instanceB),
            )
            await e2e.step("Preserve settings edited by separate live instances", () =>
                checkSettingsMerge(dlineDir, instanceA, instanceB),
            )

            for (const surface of [instanceA, instanceB]) {
                await surface.sidebar.getByTestId("tab-api-config").click()
                await expect(surface.sidebar.getByRole("heading", { name: "Model Configuration" })).toBeVisible()
            }
            await e2e.step("Merge concurrent Profile renames and apply a later rename in the second instance", async () => {
                await Promise.all([enterManageMode(instanceA), enterManageMode(instanceB)])

                const profileAName = E2E_PROFILE_NAMES.persistence
                const profileBName = E2E_PROFILE_NAMES.mockDeepSeek
                const initialProfiles = await readProfiles(dlineDir)
                const profileAId = initialProfiles.find((profile) => profile.name === profileAName)?.id
                const profileBId = initialProfiles.find((profile) => profile.name === profileBName)?.id
                if (!profileAId || !profileBId) throw new Error("Required E2E Profiles are missing")

                const profileAConcurrentName = `${profileAName} Concurrent A`
                const profileBConcurrentName = `${profileBName} Concurrent B`
                await Promise.all([
                    renameProfile(instanceA, profileAName, profileAConcurrentName),
                    renameProfile(instanceB, profileBName, profileBConcurrentName),
                ])

                await expect
                    .poll(async () => {
                        const profiles = await readProfiles(dlineDir)
                        return {
                            profileA: profiles.find((profile) => profile.id === profileAId)?.name,
                            profileB: profiles.find((profile) => profile.id === profileBId)?.name,
                        }
                    })
                    .toEqual({ profileA: profileAConcurrentName, profileB: profileBConcurrentName })

                for (const surface of [instanceA, instanceB]) {
                    await expect(profileNameInput(surface, profileAConcurrentName)).toBeVisible()
                    await expect(profileNameInput(surface, profileBConcurrentName)).toBeVisible()
                }

                const externallyRenamedProfile = `${profileAName} External Commit`
                await renameProfile(instanceA, profileAConcurrentName, externallyRenamedProfile)
                await expect
                    .poll(async () => (await readProfiles(dlineDir)).find((profile) => profile.id === profileAId)?.name)
                    .toBe(externallyRenamedProfile)
                await expect(profileNameInput(instanceB, externallyRenamedProfile)).toBeVisible()
                await expect(profileNameInput(instanceB, profileAConcurrentName)).toHaveCount(0)
            })
            for (const surface of [instanceA, instanceB]) {
                await surface.sidebar.getByRole("button", { name: "Done managing profiles" }).click()
            }

            const initialProfiles = await readProfiles(dlineDir)
            const [activeProfile, overProfile] = initialProfiles
            if (!activeProfile || !overProfile) throw new Error("At least two E2E Profiles are required for sorting")
            const expectedProfiles = [overProfile, activeProfile, ...initialProfiles.slice(2)]
            const expectedIds = expectedProfiles.map((profile) => profile.id)
            const expectedNames = expectedProfiles.map((profile) => profile.name)

            await e2e.step("Reorder Profiles by keyboard and verify both instance views and themes", async () => {
                const page = instanceA.sidebar.page()
                await page.bringToFront()
                const dragHandle = instanceA.sidebar.getByRole("button", { name: `Reorder ${activeProfile.name}` })
                await dragHandle.focus()
                await expect(dragHandle).toBeFocused()
                await page.keyboard.press("Space")
                await expect(dragHandle).toHaveAttribute("aria-pressed", "true")
                // The initial collision is announced after the keyboard drag has a measured drop target.
                const dragStatus = instanceA.sidebar.getByRole("status")
                await expect(dragStatus).toContainText(`droppable area ${activeProfile.id}`)
                await expect(dragHandle).toBeFocused()
                await page.keyboard.press("ArrowDown")
                await expect(dragStatus).toContainText(`droppable area ${overProfile.id}`)
                await page.keyboard.press("Space")

                await expect.poll(async () => (await readProfiles(dlineDir)).map((profile) => profile.id)).toEqual(expectedIds)
                await expectProfileOrder(instanceA, expectedNames)
                await expectProfileOrder(instanceB, expectedNames)
                await expectResponsiveProfileLayout(instanceB)
                await selectColorTheme(instanceB, "Default Light Modern", "vscode-light")
                await expectResponsiveProfileLayout(instanceB)
                await selectColorTheme(instanceB, "Default High Contrast", "vscode-high-contrast")
                await expectResponsiveProfileLayout(instanceB)
            })

            await e2e.step("Exit immediately after a shortcut change and recover settings and Profile order", async () => {
                await closeInstance(instanceB)
                await openGeneral(instanceA)
                expect((await readSettings(dlineDir)).chatInputSendShortcut).toBe("shiftEnter")
                await changeShortcut(instanceA, "enter")
                await closeInstance(instanceA)

                const reopened = await launcher.launch("profile-instance-reopened")
                await openApiSettings(reopened)
                await expectProfileOrder(reopened, expectedNames)
                await openGeneral(reopened)
                await expectShortcut(reopened, "enter")
                expect(await readSettings(dlineDir)).toMatchObject({
                    chatInputSendShortcut: "enter",
                    terminalOutputLineLimit: 900,
                })
            })
        } finally {
            await launcher.dispose()
        }
    },
)

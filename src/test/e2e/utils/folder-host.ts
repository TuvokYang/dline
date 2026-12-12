import { cpSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { expect, type Frame, type Page } from "@playwright/test"
import type { ElectronApplication } from "playwright"
import { recordHostCheckout } from "./functional-host-timing"
import { E2ETestHelper, e2e } from "./helpers"
import { closeElectronHost } from "./host-lifecycle"
import { createLaunchIsolation, disposeLaunchIsolation, type VSCodeLaunchIsolation } from "./vscode-launch-isolation"

/**
 * A host owned by one functional folder. It outlives a single test, so it keeps the
 * worker-lifetime workspace and Dline data root it was launched with instead of the
 * per-test directories the base fixtures recreate and delete.
 */
export interface FolderHost {
    app: ElectronApplication
    page: Page
    sidebar: Frame
    /** The user data root this host writes to; assertions must read this one, not the per-test one. */
    readonly userDataDir: string
    /** The Dline data root of this host, for tests that inspect persisted files. */
    readonly dlineDir: string
    readonly dlineHomeDir: string
    readonly dlineDocsDir: string
    /** The workspace this host opened, for tests that hand paths to the product. */
    readonly workspaceDir: string
    restart: () => Promise<void>
    /** Leave the previous test's task so the next one starts from an empty composer. */
    closeOpenTask: () => Promise<void>
    /**
     * Return the host to what its first test inherited: no open task and the model the folder
     * launched with. A test that selects another model would otherwise hand that selection to
     * the next test, which scripts responses for the baseline provider.
     */
    restoreBaseline: () => Promise<void>
    /** Fail on unexpected output produced by this test, not by earlier files in the folder. */
    expectNoNewDlineErrors: (allowed?: RegExp[]) => Promise<void>
}

interface FolderDirectories {
    readonly dlineDir: string
    readonly dlineHomeDir: string
    readonly dlineDocsDir: string
}

interface FolderHostSlot {
    host: FolderHost | undefined
    launchSignature: string | undefined
    /** Errors an earlier file in this folder already classified as expected for this host. */
    allowedErrors: RegExp[]
}

interface FolderWorkerFixtures {
    folderDirectories: FolderDirectories
    folderExtensionsDir: string
    folderLaunchIsolation: VSCodeLaunchIsolation
    folderWorkspaceDir: string
    folderHostSlot: FolderHostSlot
}

/**
 * Launch options that change what the host is: they cannot differ between files sharing
 * one host, so a mismatch is reported instead of silently reusing the wrong app.
 */
interface LaunchOptions {
    installVsix: boolean
    isolateOsHome: boolean
    devWebview: boolean
    mockConda: boolean
    profileMode: string
}

export const folderE2e = e2e.extend<{ folderHost: FolderHost }, FolderWorkerFixtures>({
    folderWorkspaceDir: [
        async ({}, use) => {
            const fixtureRoot = path.join(E2ETestHelper.E2E_TESTS_DIR, "fixtures")
            const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), "dline-e2e-folder-workspace-"))
            const copiedWorkspaceDir = path.join(temporaryRoot, "workspace")
            cpSync(path.join(fixtureRoot, "workspace"), copiedWorkspaceDir, { recursive: true })
            await use(realpathSync.native(copiedWorkspaceDir))
        },
        { scope: "worker" },
    ],
    folderDirectories: [
        async ({ dlineStateTemplateDir }, use) => {
            const root = mkdtempSync(path.join(os.tmpdir(), "dline-e2e-folder-data-"))
            const dlineDir = path.join(root, "dline")
            const dlineDocsDir = path.join(root, "docs")
            cpSync(dlineStateTemplateDir, dlineDir, { recursive: true })
            mkdirSync(dlineDocsDir, { recursive: true })
            await use({ dlineDir, dlineHomeDir: dlineDir, dlineDocsDir })
        },
        { scope: "worker" },
    ],
    folderExtensionsDir: [
        async ({}, use) => {
            await use(mkdtempSync(path.join(os.tmpdir(), "dline-e2e-folder-extensions-")))
        },
        { scope: "worker" },
    ],
    folderLaunchIsolation: [
        async ({}, use) => {
            await use(createLaunchIsolation("dline-e2e-folder-user-data-"))
        },
        { scope: "worker" },
    ],
    // This fixture depends on every folder resource so it is torn down first: the host must
    // exit before its workspace, data root, extension slot and portable profile are removed.
    folderHostSlot: [
        async ({ folderDirectories, folderExtensionsDir, folderLaunchIsolation, folderWorkspaceDir }, use) => {
            const slot: FolderHostSlot = { host: undefined, launchSignature: undefined, allowedErrors: [] }
            try {
                await use(slot)
            } finally {
                await closeElectronHost(slot.host?.app)
                slot.host = undefined
                slot.launchSignature = undefined
                slot.allowedErrors = []
                await Promise.all([
                    disposeLaunchIsolation(folderLaunchIsolation),
                    E2ETestHelper.rmForRetries(path.dirname(folderWorkspaceDir), { recursive: true, force: true }),
                    E2ETestHelper.rmForRetries(path.dirname(folderDirectories.dlineDir), {
                        recursive: true,
                        force: true,
                    }),
                    E2ETestHelper.rmForRetries(folderExtensionsDir, { recursive: true, force: true }),
                ])
            }
        },
        { scope: "worker" },
    ],
    folderHost: async (
        {
            folderHostSlot,
            folderDirectories,
            folderWorkspaceDir,
            folderExtensionsDir,
            folderLaunchIsolation,
            helper,
            openVSCode,
            installVsix,
            isolateOsHome,
            devWebview,
            mockConda,
            profileMode,
        },
        use,
        testInfo,
    ) => {
        const launchOptions: LaunchOptions = { installVsix, isolateOsHome, devWebview, mockConda, profileMode }
        const launchSignature = JSON.stringify(launchOptions)
        // Captured before a launch so the first file sees startup output, while a later file
        // ignores what the previous one wrote, including errors it produced on purpose.
        const outputBaseline = E2ETestHelper.dlineOutputBaseline(folderLaunchIsolation.userDataDir)
        if (folderHostSlot.host && folderHostSlot.launchSignature !== launchSignature) {
            throw new Error(
                `Folder host was launched with ${folderHostSlot.launchSignature} but this file needs ${launchSignature}. ` +
                    "A file whose launch options differ cannot share the folder host; keep it as its own launch.",
            )
        }

        let baselineModelLabel: string | undefined
        const launch = async (restoring = false) => {
            const app = await openVSCode(
                folderWorkspaceDir,
                {},
                {
                    overrides: {
                        ...folderDirectories,
                        extensionsDir: folderExtensionsDir,
                        launchIsolation: folderLaunchIsolation,
                    },
                },
            )
            try {
                const page = await app.firstWindow()
                await E2ETestHelper.openClineSidebar(page, { restoring })
                const sidebar = await helper.getSidebar(page)
                await E2ETestHelper.dismissWhatsNewModal(sidebar)
                await helper.signin(sidebar)
                // Captured once, from the folder's own launch, so restoring needs no model names.
                if (baselineModelLabel === undefined) {
                    const modelSwitcher = sidebar.getByRole("button", { name: "Select model" })
                    await expect(modelSwitcher).toBeVisible()
                    baselineModelLabel = (await modelSwitcher.innerText()).trim()
                }
                return { app, page, sidebar }
            } catch (error) {
                await closeElectronHost(app)
                throw error
            }
        }

        const reusesHost = folderHostSlot.host !== undefined
        if (!folderHostSlot.host) {
            const opened = await launch()
            const host: FolderHost = {
                ...opened,
                userDataDir: folderLaunchIsolation.userDataDir,
                dlineDir: folderDirectories.dlineDir,
                dlineHomeDir: folderDirectories.dlineHomeDir,
                dlineDocsDir: folderDirectories.dlineDocsDir,
                workspaceDir: folderWorkspaceDir,
                // A restart is part of the assertion, not a way to get a fresh host: the folder
                // keeps the same data root and workspace, only the process is replaced.
                restart: async () => {
                    await closeElectronHost(host.app, { requireGraceful: true })
                    helper.clearCachedFrame()
                    const reopened = await launch(true)
                    host.app = reopened.app
                    host.page = reopened.page
                    host.sidebar = reopened.sidebar
                },
                closeOpenTask: async () => {
                    const close = host.sidebar.getByRole("button", { name: "Close Task", exact: true })
                    if ((await close.count()) === 0) return
                    await close.click()
                    await expect(close).toHaveCount(0)
                },
                restoreBaseline: async () => {
                    await host.closeOpenTask()
                    if (!baselineModelLabel) return
                    // Restoring is hygiene, not an assertion. A folder that renames or removes profiles
                    // legitimately stops offering this label, and that must not fail the next test.
                    try {
                        const modelSwitcher = host.sidebar.getByRole("button", { name: "Select model" })
                        if ((await modelSwitcher.innerText()).trim() === baselineModelLabel) return
                        await modelSwitcher.click({ timeout: 5_000 })
                        const baselineOption = host.sidebar
                            .getByRole("option")
                            .filter({ has: host.sidebar.getByText(baselineModelLabel, { exact: true }) })
                        if ((await baselineOption.count()) === 0) {
                            await host.page.keyboard.press("Escape")
                            return
                        }
                        await baselineOption.first().click({ timeout: 5_000 })
                        await expect.poll(async () => (await modelSwitcher.innerText()).trim()).toBe(baselineModelLabel)
                    } catch {
                        await host.page.keyboard.press("Escape").catch(() => undefined)
                    }
                },
                // One host writes one Output channel, so an error that an earlier file declared
                // expected stays expected for the rest of the folder. Otherwise a line flushed a
                // moment late would fail the next file's assertion.
                expectNoNewDlineErrors: async (allowed = []) => {
                    const ignored = [...folderHostSlot.allowedErrors, ...allowed]
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(folderLaunchIsolation.userDataDir, ignored, outputBaseline)
                    folderHostSlot.allowedErrors.push(...allowed)
                },
            }
            folderHostSlot.host = host
        }
        folderHostSlot.launchSignature = launchSignature
        const host = folderHostSlot.host
        // Only a host created by an earlier test carries state forward; the launching test is
        // already at the baseline and must not pay for an extra interaction.
        if (reusesHost) await host.restoreBaseline()
        recordHostCheckout(host.app, reusesHost)
        await use(host)

        // A failed test may have left the app in an unknown state; do not hand that state
        // to the next file in the folder.
        if (testInfo.status !== testInfo.expectedStatus) {
            try {
                await closeElectronHost(host.app)
                const output = E2ETestHelper.readDlineOutputSince(host.userDataDir, outputBaseline)
                if (output) await testInfo.attach("folder-dline-output.log", { body: output, contentType: "text/plain" })
            } finally {
                folderHostSlot.host = undefined
                folderHostSlot.launchSignature = undefined
                folderHostSlot.allowedErrors = []
            }
        }
    },
})

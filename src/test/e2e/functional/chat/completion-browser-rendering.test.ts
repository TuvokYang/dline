import { readFile, rm, writeFile } from "node:fs/promises"
import * as path from "node:path"
import type { ClineApiServerMock } from "@e2e/fixtures/server"
import { E2E_PROFILE_NAMES } from "@e2e/utils/api-profile"
import { type ComposerTextReaderWindow, composerAtoms, expectComposerText, installComposerTextReader } from "@e2e/utils/composer"
import { type FolderHost, folderE2e } from "@e2e/utils/folder-host"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { closeElectronHost } from "@e2e/utils/host-lifecycle"
import { readTaskUiMessagesText, snapshotTaskIds, waitForNewTaskId } from "@e2e/utils/task-instance-store"
import { CHROMIUM_SEED_TIMEOUT_MS, prepareBrowserExecutable, resolveRunChromiumSeed } from "@e2e/utils/web-fetch-browser-fixture"
import { expect, type Frame, type Locator, type Page } from "@playwright/test"
import { URI } from "vscode-uri"

async function selectProfile(sidebar: Frame, profileName: string): Promise<void> {
    const modelSwitcher = sidebar.getByRole("button", { name: "Select model" })
    if ((await modelSwitcher.innerText()).trim() === profileName) return

    await modelSwitcher.click()
    const profileOption = sidebar.getByRole("option").filter({ has: sidebar.getByText(profileName, { exact: true }) })
    await expect(profileOption).toHaveCount(1)
    await profileOption.click()
    await expect(modelSwitcher).toHaveText(profileName)
}

async function setAutoApproveAction(sidebar: Frame, label: string, enabled: boolean): Promise<void> {
    await sidebar.getByLabel("Open auto-approve settings").click()
    const checkbox = sidebar.locator("vscode-checkbox").filter({ hasText: label })
    await expect(checkbox).toHaveCount(1)
    const isChecked = () => checkbox.evaluate((element) => Boolean((element as HTMLInputElement).checked))
    if ((await isChecked()) !== enabled) {
        await sidebar.getByText(label, { exact: true }).click()
    }
    await expect.poll(isChecked).toBe(enabled)
    await sidebar.getByLabel("Close auto-approve settings").click()
}

async function configureBrowser({ page, sidebar, dlineDir }: FolderHost, executable: string): Promise<void> {
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await expect(sidebar.getByRole("heading", { name: "API Configuration" })).toBeVisible()
    await sidebar.getByTestId("tab-browser").click()
    await expect(sidebar.getByRole("heading", { name: "Browser Settings" })).toBeVisible()

    const disableBrowserTool = sidebar.getByRole("checkbox", { name: "Disable browser tool usage", exact: true })
    await expect(disableBrowserTool).toBeVisible()
    if (await disableBrowserTool.isChecked()) await disableBrowserTool.press("Space")
    await expect(disableBrowserTool).not.toBeChecked()

    const executableField = sidebar.locator("#chrome-executable-path").locator("input")
    await executableField.fill(executable)
    await executableField.press("Tab")
    const settingsFile = path.join(dlineDir, "data", "settings", "settings.json")
    await expect
        .poll(async () => JSON.parse(await readFile(settingsFile, "utf8")).browserSettings?.chromeExecutablePath)
        .toBe(executable)
    await sidebar.getByRole("button", { name: "Done", exact: true }).click()
    await expect(sidebar.getByTestId("chat-input")).toBeVisible()
}

async function closeTask(sidebar: Frame): Promise<void> {
    const close = sidebar.getByRole("button", { name: "Close Task", exact: true })
    await expect(close).toBeVisible()
    await close.click()
    await expect(close).toHaveCount(0)
    const input = sidebar.getByTestId("chat-input")
    await expect(input).toBeEnabled()
    await expectComposerText(input, "")
}

async function closeAndReopenTask(page: Page, sidebar: Frame, taskText: string): Promise<void> {
    await closeTask(sidebar)
    await page.getByRole("button", { name: "History", exact: true }).click()
    await E2ETestHelper.dismissWhatsNewModal(sidebar)
    const historyTask = sidebar.locator(".history-item").filter({ hasText: taskText })
    await expect(historyTask).toHaveCount(1)
    await historyTask.click()
    await expect(sidebar.getByRole("button", { name: "Close Task", exact: true })).toBeVisible()
    await expect(sidebar.getByText(taskText, { exact: true }).first()).toBeVisible()
}

async function sendTask(sidebar: Frame, text: string): Promise<void> {
    const input = sidebar.getByTestId("chat-input")
    await input.fill(text)
    await sidebar.getByTestId("send-button").click()
    await expect(sidebar.getByText(text, { exact: true }).first()).toBeVisible()
}

async function checkReasoning(page: Page, sidebar: Frame, server: ClineApiServerMock): Promise<void> {
    const taskText = "Complete after showing one reasoning summary."
    const reasoningMarker = "E2E_REASONING_BEFORE_COMPLETION"
    const completionMarker = "E2E_REASONING_COMPLETION_DONE"
    server.enqueueResponses("openai-compatible-responses", {
        type: "tool",
        id: "call_reasoning_completion_order",
        name: "attempt_completion",
        arguments: { result: completionMarker },
        afterToolCompletionReasoning: reasoningMarker,
        afterToolCompletionDelayMs: 20,
    })

    await sendTask(sidebar, taskText)
    const thinking = sidebar.getByRole("button", { name: "Thinking", exact: true }).last()
    const completionCards = sidebar.getByTestId("completion-output-scroll").filter({ hasText: completionMarker })
    await expect(thinking).toBeVisible()
    await expect(completionCards).toHaveCount(1)
    const completion = completionCards.first()

    const reasoningPrecedesCompletion = await thinking.evaluate(
        (thinkingElement, completionElement) => {
            if (!(completionElement instanceof Node)) return false
            return Boolean(thinkingElement.compareDocumentPosition(completionElement) & Node.DOCUMENT_POSITION_FOLLOWING)
        },
        await completion.elementHandle(),
    )
    expect(reasoningPrecedesCompletion).toBe(true)
    await thinking.click()
    await expect(sidebar.getByText(reasoningMarker, { exact: false }).last()).toBeVisible()
    await expect(sidebar.getByText("Thinking...", { exact: true })).toHaveCount(0)
    await expect(sidebar.getByText("Waiting...", { exact: true })).toHaveCount(0)

    expectRequests(server, "openai-compatible-responses", 1)
    await closeAndReopenTask(page, sidebar, taskText)
    const restoredThinking = sidebar.getByRole("button", { name: "Thinking", exact: true }).last()
    const restoredCompletionCards = sidebar.getByTestId("completion-output-scroll").filter({ hasText: completionMarker })
    await expect(restoredThinking).toBeVisible()
    await expect(restoredCompletionCards).toHaveCount(1)
    const restoredCompletion = restoredCompletionCards.first()
    const restoredReasoningPrecedesCompletion = await restoredThinking.evaluate(
        (thinkingElement, completionElement) => {
            if (!(completionElement instanceof Node)) return false
            return Boolean(thinkingElement.compareDocumentPosition(completionElement) & Node.DOCUMENT_POSITION_FOLLOWING)
        },
        await restoredCompletion.elementHandle(),
    )
    expect(restoredReasoningPrecedesCompletion).toBe(true)
    expectRequests(server, "openai-compatible-responses", 1)
    await expect(sidebar.getByText("Thinking...", { exact: true })).toHaveCount(0)
    await expect(sidebar.getByText("Waiting...", { exact: true })).toHaveCount(0)
}

async function checkBrowserSession(host: FolderHost, server: ClineApiServerMock, executable: string): Promise<void> {
    const { page, sidebar, dlineDocsDir } = host
    await configureBrowser(host, executable)
    await setAutoApproveAction(sidebar, "Use the browser", true)

    const taskText = "Use the local browser page, scroll down and up, then complete."
    const browserUrl = `${server.baseUrl}/mock/web-fetch/page`
    const reasoningMarker = "E2E_BROWSER_REASONING_OUTSIDE_FRAME"
    const responseMarker = "E2E_BROWSER_RESPONSE_OUTSIDE_FRAME"
    const completionMarker = "E2E_BROWSER_RENDERING_DONE"
    server.enqueueResponses(
        "openai-compatible-responses",
        {
            type: "tool",
            id: "call_browser_launch_rendering",
            name: "browser_action",
            arguments: { action: "launch", url: browserUrl },
        },
        {
            type: "tool",
            id: "call_browser_scroll_down_rendering",
            name: "browser_action",
            arguments: { action: "scroll_down" },
            reasoning: reasoningMarker,
        },
        {
            type: "message",
            text: responseMarker,
        },
        {
            type: "tool",
            id: "call_browser_scroll_up_rendering",
            name: "browser_action",
            arguments: { action: "scroll_up" },
        },
        {
            type: "tool",
            id: "call_browser_rendering_completion",
            name: "attempt_completion",
            arguments: { result: completionMarker },
            holdUntilReleased: "browser-rendering-completion",
        },
    )

    const tasksBefore = await snapshotTaskIds(dlineDocsDir)
    await sendTask(sidebar, taskText)
    const taskId = await waitForNewTaskId(dlineDocsDir, tasksBefore)
    // Navigation and each scroll start a new round, with a separate response budget.
    const rounds = ["launch", "scroll down", "assistant text", "scroll up", "completion"]
    for (const [index, round] of rounds.entries()) {
        await expect
            .poll(() => server.getRequestCount("openai-compatible-responses"), { message: `Browser round: ${round}` })
            .toBeGreaterThanOrEqual(index + 1)
    }

    // Ordinary assistant text ends a browser group; the later scroll opens a second group.
    const frames = sidebar.getByTestId("browser-session-frame")
    await expect(frames).toHaveCount(2)
    const navigableSession = sidebar
        .getByTestId("browser-session")
        .filter({ has: sidebar.getByTestId("browser-session-toolbar") })
    await expect(navigableSession).toHaveCount(1)
    const frame = navigableSession.getByTestId("browser-session-frame")
    const toolbar = frame.getByTestId("browser-session-toolbar")
    const previous = toolbar.getByRole("button", { name: "Previous browser step" })
    const screenshot = frame.getByRole("img", { name: "Browser screenshot" })
    const stepsToggle = navigableSession.getByTestId("browser-session-steps-toggle")
    const steps = navigableSession.getByTestId("browser-session-steps")
    const response = sidebar.getByText(responseMarker, { exact: false })
    await expect(frame).toBeVisible()
    await expect(toolbar).toBeVisible()
    await expect(previous).toBeVisible()
    await expect(screenshot).toBeVisible()
    await expect(response).toHaveCount(1)
    await expect(frame.getByRole("button", { name: "Thinking", exact: true })).toHaveCount(0)
    await expect(frames.getByText(responseMarker, { exact: false })).toHaveCount(0)
    // Each round's thinking sits in the steps card under the frame, folded until the reader opens it.
    await expect(stepsToggle).toHaveAttribute("aria-expanded", "false")
    await stepsToggle.press("Enter")
    await expect(stepsToggle).toHaveAttribute("aria-expanded", "true")
    const thinking = steps.getByRole("button", { name: "Thinking", exact: true })
    await expect(thinking).toHaveCount(1)
    await thinking.press("Enter")
    const reasoning = sidebar.getByText(reasoningMarker, { exact: false })
    await expect(reasoning).toHaveCount(1)
    await expect(steps.getByText(reasoningMarker, { exact: false })).toHaveCount(1)
    await expect(frame.getByText(reasoningMarker, { exact: false })).toHaveCount(0)

    // Page navigation sits inside the frame, under the screenshot it pages through.
    await expect(frame.getByTestId("browser-session-toolbar")).toHaveCount(1)
    const screenshotPrecedesToolbar = await screenshot.evaluate(
        (screenshotElement, toolbarElement) => {
            if (!(toolbarElement instanceof Node)) return false
            return Boolean(screenshotElement.compareDocumentPosition(toolbarElement) & Node.DOCUMENT_POSITION_FOLLOWING)
        },
        await toolbar.elementHandle(),
    )
    expect(screenshotPrecedesToolbar).toBe(true)
    const framePrecedesReasoning = await frame.evaluate(
        (frameElement, reasoningElement) => {
            if (!(reasoningElement instanceof Node)) return false
            return Boolean(frameElement.compareDocumentPosition(reasoningElement) & Node.DOCUMENT_POSITION_FOLLOWING)
        },
        await reasoning.elementHandle(),
    )
    expect(framePrecedesReasoning).toBe(true)

    // Finish reading the earlier steps before returning to the tail for the live completion.
    await stepsToggle.press("Enter")
    await expect(stepsToggle).toHaveAttribute("aria-expanded", "false")
    const scrollToBottom = sidebar.getByRole("button", { name: "Scroll to bottom", exact: true })
    if (await scrollToBottom.isVisible()) await scrollToBottom.click()
    server.releaseResponseGate("browser-rendering-completion")
    await expect(
        sidebar.getByRole("contentinfo").getByRole("button", { name: "Start New Task", exact: true }).first(),
    ).toBeVisible()
    await expect
        .poll(async () => (await readTaskUiMessagesText(dlineDocsDir, taskId)).includes(completionMarker), {
            message: "Completed browser task must persist the completion in its UI messages",
        })
        .toBe(true)
    await expect(sidebar.getByTestId("completion-output-scroll").filter({ hasText: completionMarker })).toBeVisible()
    expectRequests(server, "openai-compatible-responses", 5)
    const consumptions = server.getMockConsumptions("openai-compatible-responses")
    expect(consumptions.slice(0, 2).map((entry) => entry.toolName)).toEqual(["browser_action", "browser_action"])
    await expect(sidebar.getByText(/Native tool 'browser_action' was not available/, { exact: false })).toHaveCount(0)

    await closeAndReopenTask(page, sidebar, taskText)
    const restoredFrames = sidebar.getByTestId("browser-session-frame")
    await expect(restoredFrames).toHaveCount(2)
    const restoredFrame = restoredFrames.filter({ has: sidebar.getByTestId("browser-session-toolbar") })
    const restoredToolbar = restoredFrame.getByTestId("browser-session-toolbar")
    await expect(restoredFrame).toBeVisible()
    await expect(restoredToolbar).toBeVisible()
    await expect(restoredToolbar.getByRole("button", { name: "Previous browser step" })).toBeVisible()
    await expect(restoredFrame.getByRole("button", { name: "Thinking", exact: true })).toHaveCount(0)
    await expect(restoredFrames.getByText(responseMarker, { exact: false })).toHaveCount(0)
    await expect(sidebar.getByText(responseMarker, { exact: false })).toHaveCount(1)
    expectRequests(server, "openai-compatible-responses", 5)
}

function expectRequests(
    server: ClineApiServerMock,
    target: "openai-compatible-chat" | "openai-compatible-responses",
    count: number,
): void {
    expect(server.getRequestCount(target)).toBe(count)
    const consumptions = server.getMockConsumptions()
    expect(consumptions).toHaveLength(count)
    expect(consumptions.map(({ target: consumedTarget, contractError }) => ({ target: consumedTarget, contractError }))).toEqual(
        Array.from({ length: count }, () => ({ target, contractError: undefined })),
    )
}

interface ReboundWindow extends ComposerTextReaderWindow {
    __dlineReboundSeen?: boolean
    __dlineReboundObserver?: MutationObserver
}

// The draft used to reappear for one render after the backend had already accepted it.
async function startReboundObserver(sidebar: Frame, marker: string): Promise<void> {
    await installComposerTextReader(sidebar)
    await sidebar.evaluate((submittedText) => {
        const scope = window as typeof window & ReboundWindow
        const readDraft = scope.__dlineE2EComposerText
        if (!readDraft) throw new Error("composer text reader is not installed")
        scope.__dlineReboundObserver?.disconnect()
        scope.__dlineReboundSeen = false
        const check = () => {
            const input = document.querySelector('[data-testid="chat-input"]')
            const echoed = Array.from(
                document.querySelectorAll('[data-testid="direct-user-input"], [data-testid="queued-user-input"]'),
            ).some((element) => element.textContent?.includes(submittedText))
            if (echoed && input && readDraft(input).includes(submittedText)) scope.__dlineReboundSeen = true
        }
        const observer = new MutationObserver(check)
        observer.observe(document.body, { childList: true, characterData: true, subtree: true })
        scope.__dlineReboundObserver = observer
        check()
    }, marker)
}

async function stopReboundObserver(sidebar: Frame): Promise<{ inputValue: string; rebound: boolean }> {
    return sidebar.evaluate(() => {
        const scope = window as typeof window & ReboundWindow
        scope.__dlineReboundObserver?.disconnect()
        const input = document.querySelector('[data-testid="chat-input"]')
        if (!input || !scope.__dlineE2EComposerText) throw new Error("composer text reader is not installed")
        const result = { inputValue: scope.__dlineE2EComposerText(input), rebound: scope.__dlineReboundSeen === true }
        delete scope.__dlineReboundObserver
        delete scope.__dlineReboundSeen
        return result
    })
}

async function pressEnterTwice(sidebar: Frame): Promise<void> {
    await sidebar.evaluate(() => {
        const input = document.querySelector<HTMLElement>('[data-testid="chat-input"]')
        if (!input) throw new Error("chat input not found")
        input.focus()
        const press = () =>
            input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }))
        // Both key events must run before React re-renders from the first optimistic clear.
        press()
        press()
    })
}

async function checkDraftRebound(sidebar: Frame, server: ClineApiServerMock): Promise<void> {
    server.enqueueOpenAiResponses(
        { type: "tool", name: "attempt_completion", arguments: { result: "E2E_REBOUND_COMPLETION_READY" } },
        { type: "tool", name: "attempt_completion", arguments: { result: "E2E_REBOUND_CONTINUATION_OK" } },
        { type: "tool", name: "attempt_completion", arguments: { result: "E2E_SINGLE_CONTINUATION_OK" } },
        {
            type: "error",
            status: 500,
            code: "unexpected_additional_request",
            message: "Feedback was dispatched more than once",
        },
    )

    await sendTask(sidebar, "E2E_REBOUND_TASK")
    await expect(sidebar.getByText("E2E_REBOUND_COMPLETION_READY", { exact: false }).last()).toBeVisible()
    const taskFooter = sidebar.getByRole("contentinfo")
    const input = sidebar.getByTestId("chat-input")
    async function expectReply(marker: string, result: string, requestCount: number, submit: () => Promise<void>) {
        await expect(taskFooter.getByText("Start New Task", { exact: true })).toBeVisible()
        await expect(input).toBeEnabled()
        await input.fill(marker)
        await startReboundObserver(sidebar, marker)
        await submit()
        await expect(sidebar.getByText(result, { exact: false }).last()).toBeVisible()
        await expect.poll(() => server.openAiRequestCount).toBe(requestCount)
        expect(JSON.stringify(server.getOpenAiRequestBodies()[requestCount - 1])).toContain(marker)
        const feedback = sidebar.getByTestId(/^(?:user|queued)-input-markdown-scroll$/).filter({ hasText: marker })
        await expect(feedback).toHaveCount(1)
        expect(await stopReboundObserver(sidebar)).toEqual({ inputValue: "", rebound: false })
    }

    await e2e.step("Accept only one reply when two Enter events arrive together", () =>
        expectReply("E2E_REBOUND_FEEDBACK", "E2E_REBOUND_CONTINUATION_OK", 2, () => pressEnterTwice(sidebar)),
    )
    await e2e.step("Keep the composer empty after an ordinary reply to the next completion", () =>
        expectReply("E2E_SINGLE_FEEDBACK", "E2E_SINGLE_CONTINUATION_OK", 3, () => input.press("Enter")),
    )
}

const browserFolderE2e = folderE2e.extend<{ browserSeed: string }>({
    browserSeed: [
        async ({}, use) => {
            await use(await resolveRunChromiumSeed())
        },
        { timeout: CHROMIUM_SEED_TIMEOUT_MS },
    ],
})

browserFolderE2e(
    "Chat - completion replies, restored reasoning, and Browser Session rendering",
    async function checkCompletionRendering({ browserSeed, folderHost, server }) {
        browserFolderE2e.setTimeout(180_000)
        const { page, sidebar } = folderHost
        await folderHost.closeOpenTask()
        await selectProfile(sidebar, E2E_PROFILE_NAMES.mockOpenAi)
        await folderE2e.step("Sent feedback never returns to the composer", () => checkDraftRebound(sidebar, server))
        await closeTask(sidebar)
        expectRequests(server, "openai-compatible-chat", 3)

        server.resetOpenAiMock()
        await selectProfile(sidebar, E2E_PROFILE_NAMES.mockOpenAiResponses)
        await folderE2e.step("Reasoning precedes completion live and after reopening History", () =>
            checkReasoning(page, sidebar, server),
        )
        await closeTask(sidebar)
        expectRequests(server, "openai-compatible-responses", 1)

        server.resetOpenAiMock()
        const executable = await prepareBrowserExecutable(folderHost.dlineHomeDir, browserSeed)
        await browserFolderE2e.step("Browser navigation stays in its frame and ordinary text stays outside", () =>
            checkBrowserSession(folderHost, server, executable),
        )
        await folderHost.expectNoNewDlineErrors()
    },
)

async function prepareLinkProfile(dlineDir: string): Promise<void> {
    const directory = path.join(dlineDir, "data", "settings")
    const profiles = JSON.parse(await readFile(path.join(directory, "api_profiles.json"), "utf8")) as Array<{ name: string }>
    const profile = profiles.find(({ name }) => name === E2E_PROFILE_NAMES.mockOpenAi)
    if (!profile) throw new Error(`Missing E2E profile: ${E2E_PROFILE_NAMES.mockOpenAi}`)
    const settingsPath = path.join(directory, "settings.json")
    const settings = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>
    settings.actModeProfile = profile.name
    settings.planModeProfile = profile.name
    settings.clineWebToolsEnabled = false
    await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8")
}

async function checkFileLink(page: Page, sidebar: Frame, server: ClineApiServerMock): Promise<void> {
    const fileName = "test-failed-1.md"
    const taskText = "Open the screenshot file and finish."
    const completion = "E2E_LOCAL_FILE_LINK_OPEN_OK"
    // A trailing bidi control character from the explorer or a log must not break the link.
    const linkText = `[${fileName}](${fileName}\u200e)`
    server.enqueueOpenAiResponses(
        { type: "message", text: `Screenshot: ${linkText}\n\n${completion}` },
        { type: "tools", tools: [{ id: "call_link_done", name: "attempt_completion", arguments: { result: completion } }] },
    )

    await sendTask(sidebar, taskText)
    const link = sidebar.getByRole("link", { name: fileName })
    await expect(link).toBeVisible()
    await link.click()
    await expect(page.getByRole("tab", { name: fileName })).toBeVisible()
    await expect(sidebar.getByTestId("completion-output-scroll").filter({ hasText: completion })).toBeVisible()
}

const MINIMAL_PDF = "%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n"

interface DroppedFile {
    name: string
    type: string
    text: string
}

// Dispatch the same DOM events VS Code delivers after admitting a drop into its Webview.
async function dispatchDrop(input: Locator, files: DroppedFile[], resourceUris: string[]): Promise<boolean> {
    return input.evaluate(
        (element, payload) => {
            const transfer = new DataTransfer()
            for (const file of payload.files) {
                transfer.items.add(new File([file.text], file.name, { type: file.type }))
            }
            if (payload.resourceUris.length > 0) {
                transfer.setData("ResourceURLs", JSON.stringify(payload.resourceUris))
                transfer.setData("application/vnd.code.uri-list", payload.resourceUris.join("\n"))
                transfer.setData("text/plain", payload.resourceUris.join("\n"))
            }
            for (const type of ["dragenter", "dragover"]) {
                element.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }))
            }
            return element.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }))
        },
        { files, resourceUris },
    )
}

async function checkFileDrops(sidebar: Frame, workspaceDir: string): Promise<void> {
    const input = sidebar.getByTestId("chat-input")
    await e2e.step("OS file objects become attachments without inserting text", async () => {
        const dropReturned = await dispatchDrop(
            input,
            [
                { name: "os-drop-report.pdf", type: "application/pdf", text: MINIMAL_PDF },
                { name: "os-drop-notes.txt", type: "text/plain", text: "os drop notes" },
                { name: "os-drop-main.rs", type: "", text: "fn main() {}\n" },
            ],
            [],
        )
        expect(dropReturned).toBe(false)
        await expect(sidebar.getByTitle("os-drop-report.pdf")).toBeVisible()
        await expect(sidebar.getByTitle("os-drop-notes.txt")).toBeVisible()
        await expect(sidebar.getByTitle("os-drop-main.rs")).toBeVisible()
        await expectComposerText(input, "")
    })

    await e2e.step("Explorer URIs attach a PDF and mention a readable source file", async () => {
        const pdfPath = path.join(workspaceDir, "explorer-drop-report.pdf")
        const sourcePath = path.join(workspaceDir, "explorer-drop-source.ts")
        try {
            await writeFile(pdfPath, MINIMAL_PDF)
            await writeFile(sourcePath, "export const explorerDrop = 1\n")
            expect(await dispatchDrop(input, [], [URI.file(pdfPath).toString()])).toBe(false)
            await expect(sidebar.getByTitle("explorer-drop-report.pdf")).toBeVisible()
            await expectComposerText(input, "")

            expect(await dispatchDrop(input, [], [URI.file(sourcePath).toString()])).toBe(false)
            await expectComposerText(input, /@\/explorer-drop-source\.ts/)
            const atoms = await composerAtoms(input)
            expect(atoms).toContainEqual(expect.objectContaining({ kind: "mention", plainText: "@/explorer-drop-source.ts" }))
            expect(atoms.filter((atom) => atom.kind === "resource").map((atom) => atom.label)).toEqual([
                expect.stringContaining("os-drop-report.pdf"),
                expect.stringContaining("os-drop-notes.txt"),
                expect.stringContaining("os-drop-main.rs"),
                expect.stringContaining("explorer-drop-report.pdf"),
            ])
        } finally {
            await rm(pdfPath, { force: true })
            await rm(sourcePath, { force: true })
        }
    })
}

e2e(
    "Chat - opens a project-relative link and stages OS and Explorer drops",
    async ({ dlineDir, dlineDocsDir, dlineHomeDir, helper, openVSCode, server, userDataDir, workspaceDir }) => {
        e2e.setTimeout(180_000)
        expect(path.resolve(dlineHomeDir)).toBe(path.resolve(dlineDir))
        expect(path.resolve(dlineDocsDir)).not.toBe(path.resolve(dlineDir))
        await prepareLinkProfile(dlineDir)
        // The test extension host disables the built-in image preview, so use a text file.
        await writeFile(path.join(workspaceDir, "test-failed-1.md"), "# E2E file link target\n")
        const app = await openVSCode(workspaceDir)
        try {
            const page = await app.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            const sidebar = await helper.getSidebar(page)
            await E2ETestHelper.dismissWhatsNewModal(sidebar)
            await helper.signin(sidebar)
            await e2e.step("Open the linked workspace file in a VS Code editor", () => checkFileLink(page, sidebar, server))
            await closeTask(sidebar)
            expectRequests(server, "openai-compatible-chat", 2)
            await e2e.step("Stage dropped files and preserve mentions in the composer", () =>
                checkFileDrops(sidebar, workspaceDir),
            )
            expectRequests(server, "openai-compatible-chat", 2)
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
        } finally {
            await closeElectronHost(app)
        }
    },
)

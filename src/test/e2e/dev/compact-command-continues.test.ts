import { readFile, writeFile } from "node:fs/promises"
import * as path from "node:path"
import { E2E_PROFILE_NAMES } from "@e2e/utils/api-profile"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { expect, type Frame } from "@playwright/test"
import type { ElectronApplication } from "playwright"

interface StoredProfile {
    id: string
    name: string
    modelId?: string
    webToolsMode?: "WEB_TOOLS_MODE_FORCE_OFF"
    openai?: { capabilities?: { contextWindow?: number } }
}

const COMPACT_INSTRUCTION_MARKER = "The current conversation is rapidly running out of context"
const profilesPath = (dlineDir: string) => path.join(dlineDir, "data", "settings", "api_profiles.json")
const settingsPath = (dlineDir: string) => path.join(dlineDir, "data", "settings", "settings.json")

async function configureManualCompaction(dlineDir: string): Promise<void> {
    const profiles = JSON.parse(await readFile(profilesPath(dlineDir), "utf8")) as StoredProfile[]
    const profile = profiles.find((candidate) => candidate.name === E2E_PROFILE_NAMES.mockOpenAiResponses)
    if (!profile) throw new Error("Missing configurable OpenAI Responses E2E profile")
    const providerConfig = profile.openai ?? {}
    profile.openai = { ...providerConfig, capabilities: { ...providerConfig.capabilities, contextWindow: 131_072 } }
    profile.modelId = "gpt-5.4-mini"
    profile.webToolsMode = "WEB_TOOLS_MODE_FORCE_OFF"
    await writeFile(profilesPath(dlineDir), `${JSON.stringify(profiles, null, 2)}\n`, "utf8")

    const settings = JSON.parse(await readFile(settingsPath(dlineDir), "utf8")) as Record<string, unknown>
    await writeFile(
        settingsPath(dlineDir),
        `${JSON.stringify(
            {
                ...settings,
                actModeProfileId: profile.id,
                actModeProfile: profile.name,
                planModeProfileId: profile.id,
                planModeProfile: profile.name,
                useAutoCondense: false,
            },
            null,
            2,
        )}\n`,
        "utf8",
    )
}

async function openSidebar(app: ElectronApplication, helper: E2ETestHelper): Promise<Frame> {
    const page = await app.firstWindow()
    await E2ETestHelper.openClineSidebar(page)
    const sidebar = await helper.getSidebar(page)
    await E2ETestHelper.dismissWhatsNewModal(sidebar)
    await helper.signin(sidebar)
    return sidebar
}

/**
 * A `/compact` typed with trailing text must go on with that text.
 *
 * `/compact <text>` asks for a summary and then asks the task to carry on. The summary is
 * the point of the command, not the end of the turn: once it lands, the round keeps going.
 *
 * Observed instead (BUGFIX-328): the summary card stayed in its receiving state while a
 * `new_task` acknowledgement was the only control offered below it. Its approve action is
 * labelled "Start New Task" (webview-ui/src/task-interaction/presentation.ts), so approving
 * the one button on screen started a new task and the trailing text never ran.
 */
e2e(
    "Manual compaction typed with trailing text continues the task instead of offering a new task",
    async ({ dlineDir, helper, openVSCode, server, userDataDir, workspaceDir }) => {
        e2e.setTimeout(180_000)
        await configureManualCompaction(dlineDir)
        server.resetOpenAiMock()
        const summaryMarker = "E2E_COMPACT_CONTINUE_SUMMARY"
        const continued = "E2E_COMPACT_CONTINUE_DONE"
        server.enqueueResponses(
            "openai-compatible-responses",
            {
                type: "tool",
                id: "call_compact_continue_read",
                name: "read_file",
                arguments: { path: "README.md" },
                expectedRequestIncludes: ["E2E_COMPACT_CONTINUE_TASK"],
            },
            {
                type: "tool",
                id: "call_compact_continue_ready",
                name: "qna_respond",
                arguments: { response: "E2E_COMPACT_CONTINUE_READY" },
                usage: { inputTokens: 80_000, outputTokens: 100 },
                expectedToolResults: [{ callId: "call_compact_continue_read", contentIncludes: "# Test Workspace" }],
            },
            {
                type: "tool",
                id: "call_compact_continue_summary",
                name: "summarize_task",
                arguments: { context: `${summaryMarker} preserves the active task.` },
                delayMs: 1_500,
                expectedRequestIncludes: [COMPACT_INSTRUCTION_MARKER],
            },
            {
                type: "tool",
                id: "call_compact_continue_reply",
                name: "qna_respond",
                arguments: { response: continued },
                expectedRequestIncludes: [summaryMarker],
                expectedRequestExcludes: [COMPACT_INSTRUCTION_MARKER],
            },
        )

        const app = await openVSCode(workspaceDir)
        try {
            const sidebar = await openSidebar(app, helper)
            const input = sidebar.getByTestId("chat-input")
            await expect(input).toBeEnabled()
            await input.fill("E2E_COMPACT_CONTINUE_TASK")
            await sidebar.getByTestId("send-button").click()
            await expect(sidebar.getByText("E2E_COMPACT_CONTINUE_READY", { exact: false }).last()).toBeVisible({
                timeout: 60_000,
            })
            // One answered tool exchange is the history `/compact` condenses.

            // The trailing text is guidance for the command, so it must not become the turn.
            await input.fill("/compact keep listening for the next batch")
            await sidebar.getByTestId("send-button").click()

            // The summary is the user's to accept before it replaces the history.
            await expect(sidebar.getByText(summaryMarker, { exact: false }).last()).toBeVisible({ timeout: 90_000 })
            const condense = sidebar.locator('vscode-button[aria-label="Condense Conversation"]')
            await expect(condense).toBeVisible({ timeout: 60_000 })
            await condense.click()
            await expect(condense).toHaveCount(0)

            // The run carried on by itself: no second user turn, no new-task offer.
            await expect(sidebar.getByText(continued, { exact: false }).last()).toBeVisible({ timeout: 90_000 })
            await expect(sidebar.locator('vscode-button[aria-label="Start New Task"]')).toHaveCount(0)
            await expect.poll(() => server.getRequestCount("openai-compatible-responses")).toBe(4)
            for (const request of server.getMockConsumptions("openai-compatible-responses")) {
                expect(request.contractError).toBeUndefined()
            }
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
        } finally {
            await app.close()
        }
    },
)

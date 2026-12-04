import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { expectComposerPlaceholder, expectComposerText } from "@e2e/utils/composer"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { expect, type Frame, type Locator } from "@playwright/test"
import { parseTaskCapabilityToggles, type TaskCapabilityToggles } from "@shared/TaskCapabilityToggles"

e2e.use({ installVsix: false })

const SKILL_NAME = "e2e-live-skill"
const WORKFLOW_NAME = "e2e-live-workflow"
const SUBAGENT_NAME = "e2e-live-agent"
const MCP_NAME = "e2e-live-mcp"
const MCP_TOOL_NAME = "e2e_workspace_echo"

interface TaskPromptContext {
    systemPrompt?: {
        frozen?: {
            text: string
            refreshedAt: number
            refreshReason: string
        }
    }
}

interface CapabilityFiles {
    skill: string
    workflow: string
    subagent: string
    mcp: string
}

async function taskIds(dlineDocsDir: string): Promise<string[]> {
    const entries = await readdir(path.join(dlineDocsDir, "tasks"), { withFileTypes: true })
    return entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
}

async function onlyTaskId(dlineDocsDir: string): Promise<string> {
    const ids = await taskIds(dlineDocsDir)
    expect(ids).toHaveLength(1)
    return ids[0]
}

async function readTaskCapabilityToggles(dlineDocsDir: string, taskId: string): Promise<TaskCapabilityToggles> {
    const settings = JSON.parse(await readFile(path.join(dlineDocsDir, "tasks", taskId, "settings.json"), "utf8")) as {
        taskCapabilityToggles?: string
    }
    const toggles = parseTaskCapabilityToggles(settings.taskCapabilityToggles)
    if (!toggles) throw new Error("Task capability toggles were not persisted")
    return toggles
}

/**
 * Read the toggles once the task has actually flushed them.
 *
 * The task directory appears before settings.json is written, so a bare read
 * right after the id shows up races the flush and fails with ENOENT.
 */
async function waitForTaskCapabilityToggles(dlineDocsDir: string, taskId: string): Promise<TaskCapabilityToggles> {
    let toggles: TaskCapabilityToggles | undefined
    await expect
        .poll(
            async () => {
                try {
                    toggles = await readTaskCapabilityToggles(dlineDocsDir, taskId)
                    return true
                } catch {
                    return false
                }
            },
            { timeout: 30_000 },
        )
        .toBe(true)
    if (!toggles) throw new Error("Task capability toggles were not persisted")
    return toggles
}

async function readPromptContext(dlineDocsDir: string, taskId: string): Promise<TaskPromptContext> {
    return JSON.parse(await readFile(path.join(dlineDocsDir, "tasks", taskId, "context.json"), "utf8"))
}

async function returnToWelcome(sidebar: Frame, input: Locator): Promise<void> {
    await sidebar.locator('vscode-button[aria-label="Start New Task"]').click()
    await expectComposerText(input, "")
    // The cleared-task placeholder arrives after the previous task finishes closing.
    await expectComposerPlaceholder(input, "Type your task here...", { timeout: 30_000 })
    await expect(input).toBeEnabled()
}

function capabilityRow(sidebar: Frame, name: string): Locator {
    return sidebar.getByText(name, { exact: true }).locator("xpath=ancestor::div[contains(@class, 'mb-2.5')][1]")
}

function taskResourceId(filePath: string): string {
    return process.platform === "win32"
        ? filePath.replace(/^([A-Z]):/, (_, drive: string) => `${drive.toLowerCase()}:`)
        : filePath
}

async function expectToggle(sidebar: Frame, name: string, enabled: boolean): Promise<Locator> {
    const toggle = capabilityRow(sidebar, name).getByRole("switch")
    await expect(toggle).toHaveCount(1)
    await expect(toggle).toHaveAttribute("data-state", enabled ? "checked" : "unchecked")
    return toggle
}

async function setToggle(sidebar: Frame, name: string, enabled: boolean): Promise<void> {
    const toggle = await expectToggle(sidebar, name, !enabled)
    await toggle.click()
    await expect(toggle).toHaveAttribute("data-state", enabled ? "checked" : "unchecked")
}

async function openCapabilityModal(sidebar: Frame): Promise<void> {
    const button = sidebar.getByRole("button", { name: "Show Dline Rules & Workflows", exact: true }).first()
    await expect(button).toBeVisible()
    await button.click()
    await expect(sidebar.getByRole("button", { name: "Hide Dline Rules & Workflows", exact: true }).first()).toBeVisible()
}

async function closeCapabilityModal(sidebar: Frame): Promise<void> {
    await sidebar.getByRole("button", { name: "Hide Dline Rules & Workflows", exact: true }).first().click()
    await expect(sidebar.getByRole("button", { name: "Show Dline Rules & Workflows", exact: true }).first()).toBeVisible()
}

async function selectCapabilityTab(sidebar: Frame, name: "Workflows" | "Skills" | "Subagents"): Promise<void> {
    const tab = sidebar.getByRole("button", { name, exact: true })
    await tab.click()
    await expect(tab).toHaveAttribute("aria-pressed", "true")
}

async function openMcpModal(sidebar: Frame): Promise<void> {
    const button = sidebar.getByRole("button", { name: "Show MCP Servers", exact: true }).first()
    await expect(button).toBeVisible()
    await button.click()
    await expect(sidebar.getByRole("button", { name: "Hide MCP Servers", exact: true }).first()).toBeVisible()
}

async function closeMcpModal(sidebar: Frame): Promise<void> {
    await sidebar.getByRole("button", { name: "Hide MCP Servers", exact: true }).first().click()
    await expect(sidebar.getByRole("button", { name: "Show MCP Servers", exact: true }).first()).toBeVisible()
}

async function createPromptCapabilities(workspaceDir: string): Promise<Omit<CapabilityFiles, "mcp">> {
    const skillDirectory = path.join(workspaceDir, ".agents", "skills", SKILL_NAME)
    const workflowDirectory = path.join(workspaceDir, ".agents", "workflows")
    const subagentDirectory = path.join(workspaceDir, ".agents", "subagents")
    await Promise.all([
        mkdir(skillDirectory, { recursive: true }),
        mkdir(workflowDirectory, { recursive: true }),
        mkdir(subagentDirectory, { recursive: true }),
    ])
    const skill = path.join(skillDirectory, "SKILL.md")
    const workflow = path.join(workflowDirectory, `${WORKFLOW_NAME}.md`)
    const subagent = path.join(subagentDirectory, `${SUBAGENT_NAME}.yml`)
    await Promise.all([
        writeFile(
            skill,
            [
                "---",
                `name: ${SKILL_NAME}`,
                "description: E2E live skill capability marker",
                "---",
                "Use this skill only for the focused E2E capability test.",
            ].join("\n"),
            "utf8",
        ),
        writeFile(
            workflow,
            [
                "---",
                `name: ${WORKFLOW_NAME}`,
                "description: E2E live workflow capability marker",
                "---",
                "Run the focused E2E capability workflow.",
            ].join("\n"),
            "utf8",
        ),
        writeFile(
            subagent,
            [
                "---",
                `name: ${SUBAGENT_NAME}`,
                "description: E2E live subagent capability marker",
                "tools:",
                "  - read_file",
                "skills: []",
                "---",
                "Read the requested file and report the result.",
            ].join("\n"),
            "utf8",
        ),
    ])
    return { skill, workflow, subagent }
}

async function createMcpCapability(workspaceDir: string): Promise<string> {
    const descriptorDirectory = path.join(workspaceDir, ".agents", "mcp")
    await mkdir(descriptorDirectory, { recursive: true })
    const descriptorPath = path.join(descriptorDirectory, `${MCP_NAME}.json`)
    await writeFile(
        descriptorPath,
        JSON.stringify(
            {
                name: MCP_NAME,
                description: "E2E live workspace MCP capability marker",
                type: "stdio",
                command: process.execPath,
                args: [path.join(E2ETestHelper.E2E_TESTS_DIR, "fixtures", "workspace-mcp-server.mjs")],
            },
            null,
            2,
        ),
        "utf8",
    )
    return descriptorPath
}

function expectCapabilityState(
    toggles: TaskCapabilityToggles,
    files: CapabilityFiles,
    mcpInternalName: string,
    enabled: boolean,
): void {
    expect({
        skills: toggles.localSkillsToggles,
        workflows: toggles.localWorkflowToggles,
        subagents: toggles.localSubagentsToggles,
        mcp: toggles.mcpServers,
    }).toEqual({
        skills: expect.objectContaining({ [taskResourceId(files.skill)]: enabled }),
        workflows: expect.objectContaining({ [taskResourceId(files.workflow)]: enabled }),
        subagents: expect.objectContaining({ [taskResourceId(files.subagent)]: enabled }),
        mcp: expect.objectContaining({ [mcpInternalName]: enabled }),
    })
}

e2e(
    "Task capabilities persist per task and resource or Rules changes apply at prompt refresh",
    async ({ dlineDocsDir, helper, page, server, sidebar, userDataDir, workspaceDir }) => {
        e2e.setTimeout(300_000)
        const webviewErrors: string[] = []
        page.on("console", (message) => {
            if (message.type() === "error") webviewErrors.push(message.text())
        })
        page.on("pageerror", (error) => webviewErrors.push(error.stack ?? error.message))
        await helper.signin(sidebar)

        const input = sidebar.getByTestId("chat-input")
        await input.fill("Verify task-local capability resources.")
        await openCapabilityModal(sidebar)

        const promptFiles = await createPromptCapabilities(workspaceDir)
        await selectCapabilityTab(sidebar, "Workflows")
        await expect(capabilityRow(sidebar, `${WORKFLOW_NAME}.md`)).toBeVisible({ timeout: 30_000 })
        await selectCapabilityTab(sidebar, "Skills")
        await expect(capabilityRow(sidebar, SKILL_NAME)).toBeVisible({ timeout: 30_000 })
        await selectCapabilityTab(sidebar, "Subagents")
        await expect(capabilityRow(sidebar, SUBAGENT_NAME)).toBeVisible({ timeout: 30_000 })

        await selectCapabilityTab(sidebar, "Workflows")
        await setToggle(sidebar, `${WORKFLOW_NAME}.md`, false)
        await selectCapabilityTab(sidebar, "Skills")
        await setToggle(sidebar, SKILL_NAME, false)
        await selectCapabilityTab(sidebar, "Subagents")
        await setToggle(sidebar, SUBAGENT_NAME, false)
        await closeCapabilityModal(sidebar)

        await openMcpModal(sidebar)
        await expect(sidebar.getByText(MCP_NAME, { exact: true })).toHaveCount(0)
        const mcp = await createMcpCapability(workspaceDir)
        await expect(capabilityRow(sidebar, MCP_NAME)).toBeVisible({ timeout: 30_000 })
        await setToggle(sidebar, MCP_NAME, false)
        await closeMcpModal(sidebar)

        server.resetOpenAiMock()
        server.enqueueOpenAiResponses(
            {
                type: "tool",
                name: "attempt_completion",
                arguments: { result: "E2E_CAPABILITY_TASK_READY" },
                expectedRequestExcludes: [SKILL_NAME, WORKFLOW_NAME, SUBAGENT_NAME, MCP_TOOL_NAME],
            },
            {
                type: "tool",
                name: "attempt_completion",
                arguments: { result: "E2E_CAPABILITY_REFRESH_APPLIED" },
                expectedRequestIncludes: [
                    SKILL_NAME,
                    WORKFLOW_NAME,
                    SUBAGENT_NAME,
                    MCP_TOOL_NAME,
                    "E2E_CAPABILITY_REFRESH_FEEDBACK",
                ],
            },
            {
                type: "tool",
                name: "attempt_completion",
                arguments: { result: "E2E_CAPABILITY_WORKSPACE_DEFAULT_TASK_READY" },
                expectedRequestIncludes: ["E2E_CAPABILITY_WORKSPACE_DEFAULT_TASK"],
                expectedRequestExcludes: [SKILL_NAME, WORKFLOW_NAME, SUBAGENT_NAME, MCP_TOOL_NAME],
            },
        )

        const sendButton = sidebar.getByTestId("send-button")
        await expectComposerText(input, "Verify task-local capability resources.")
        await expectComposerPlaceholder(input, "Type your task here...")
        await expect(sendButton).toHaveCount(1)
        await expect(sendButton).toBeEnabled()
        await sendButton.click()
        await expectComposerText(input, "", { timeout: 5_000, message: `Webview errors: ${webviewErrors.join("\n")}` })
        await expect(sidebar.getByText("E2E_CAPABILITY_TASK_READY", { exact: false }).last()).toBeVisible({ timeout: 60_000 })
        const taskId = await onlyTaskId(dlineDocsDir)
        const initialToggles = await waitForTaskCapabilityToggles(dlineDocsDir, taskId)
        const mcpInternalNames = Object.keys(initialToggles.mcpServers).filter((name) => name.startsWith(`${MCP_NAME}@`))
        expect(mcpInternalNames).toHaveLength(1)
        const mcpInternalName = mcpInternalNames[0]
        const files: CapabilityFiles = { ...promptFiles, mcp }
        expectCapabilityState(initialToggles, files, mcpInternalName, false)
        const initialPromptContext = await readPromptContext(dlineDocsDir, taskId)
        const initialFrozen = initialPromptContext.systemPrompt?.frozen
        if (!initialFrozen) throw new Error("Initial task system prompt was not persisted")
        const refreshButton = sidebar.locator("button:has(svg.lucide-refresh-cw)").first()
        const freshnessWarning = refreshButton.getByTestId("prompt-freshness-warning")
        await expect(refreshButton).toBeVisible()
        await expect(freshnessWarning).toHaveCount(0)

        await openCapabilityModal(sidebar)
        await selectCapabilityTab(sidebar, "Workflows")
        await setToggle(sidebar, `${WORKFLOW_NAME}.md`, true)
        await selectCapabilityTab(sidebar, "Skills")
        await setToggle(sidebar, SKILL_NAME, true)
        await selectCapabilityTab(sidebar, "Subagents")
        await setToggle(sidebar, SUBAGENT_NAME, true)
        await closeCapabilityModal(sidebar)
        await openMcpModal(sidebar)
        await setToggle(sidebar, MCP_NAME, true)
        await closeMcpModal(sidebar)

        await expect
            .poll(async () => readTaskCapabilityToggles(dlineDocsDir, taskId))
            .toEqual(expect.objectContaining({ mcpServers: expect.objectContaining({ [mcpInternalName]: true }) }))
        expectCapabilityState(await readTaskCapabilityToggles(dlineDocsDir, taskId), files, mcpInternalName, true)
        await expect.poll(() => server.getRequestCount("openai-compatible-chat")).toBe(1)
        await expect(freshnessWarning).toBeVisible({ timeout: 30_000 })
        await refreshButton.hover()
        const freshnessTooltip = sidebar.getByRole("tooltip").filter({ hasText: "Prompt update available" })
        await expect(freshnessTooltip).toContainText("Workflows changed")
        await expect(freshnessTooltip).toContainText("Skills changed")
        await expect(freshnessTooltip).toContainText("Subagents changed")
        await expect(freshnessTooltip).toContainText("MCP tools changed")

        const beforeRefresh = await readPromptContext(dlineDocsDir, taskId)
        const beforeFrozen = beforeRefresh.systemPrompt?.frozen
        if (!beforeFrozen) throw new Error("Stale task system prompt was not persisted")
        expect(beforeFrozen.refreshedAt).toBe(initialFrozen.refreshedAt)
        expect(beforeFrozen.text).not.toContain(SKILL_NAME)
        expect(beforeFrozen.text).not.toContain(WORKFLOW_NAME)
        expect(beforeFrozen.text).not.toContain(SUBAGENT_NAME)
        expect(beforeFrozen.text).not.toContain(MCP_TOOL_NAME)

        await refreshButton.click()
        const dialog = sidebar.getByRole("dialog")
        await dialog.getByRole("button", { name: "Confirm", exact: true }).click()
        await expect(sidebar.getByRole("heading", { name: "Refresh Prompt Cache", exact: true })).not.toBeVisible()
        await expect
            .poll(async () => (await readPromptContext(dlineDocsDir, taskId)).systemPrompt?.frozen?.refreshReason)
            .toBe("manual")
        const refreshed = (await readPromptContext(dlineDocsDir, taskId)).systemPrompt?.frozen
        if (!refreshed) throw new Error("Refreshed task system prompt was not persisted")
        expect(refreshed.refreshedAt).toBeGreaterThan(beforeFrozen.refreshedAt)
        expect(refreshed.text).toContain(SKILL_NAME)
        expect(refreshed.text).toContain(WORKFLOW_NAME)
        expect(refreshed.text).toContain(SUBAGENT_NAME)
        expect(refreshed.text).toContain(MCP_TOOL_NAME)
        await expect(freshnessWarning).toHaveCount(0)
        expect(server.getRequestCount("openai-compatible-chat")).toBe(1)

        await input.fill("E2E_CAPABILITY_REFRESH_FEEDBACK")
        await input.press("Enter")
        await expect(sidebar.getByText("E2E_CAPABILITY_REFRESH_APPLIED", { exact: false }).last()).toBeVisible({
            timeout: 60_000,
        })
        expect(server.getMockConsumptions("openai-compatible-chat")[1].contractError).toBeUndefined()

        await returnToWelcome(sidebar, input)
        await input.fill("E2E_CAPABILITY_WORKSPACE_DEFAULT_TASK")
        await input.press("Enter")
        await expect(sidebar.getByText("E2E_CAPABILITY_WORKSPACE_DEFAULT_TASK_READY", { exact: false }).last()).toBeVisible({
            timeout: 60_000,
        })
        const newTaskIds = await taskIds(dlineDocsDir)
        expect(newTaskIds).toHaveLength(2)
        const newTaskId = newTaskIds.find((candidate) => candidate !== taskId)
        if (!newTaskId) throw new Error("Workspace-default capability task was not persisted")
        expectCapabilityState(await waitForTaskCapabilityToggles(dlineDocsDir, newTaskId), files, mcpInternalName, false)
        expect(server.getMockConsumptions("openai-compatible-chat")[2].contractError).toBeUndefined()

        await openCapabilityModal(sidebar)
        await selectCapabilityTab(sidebar, "Workflows")
        await expectToggle(sidebar, `${WORKFLOW_NAME}.md`, false)
        await selectCapabilityTab(sidebar, "Skills")
        await expectToggle(sidebar, SKILL_NAME, false)
        await selectCapabilityTab(sidebar, "Subagents")
        await expectToggle(sidebar, SUBAGENT_NAME, false)
        await closeCapabilityModal(sidebar)
        await openMcpModal(sidebar)
        await expectToggle(sidebar, MCP_NAME, false)
        await closeMcpModal(sidebar)

        await openCapabilityModal(sidebar)
        await Promise.all([rm(files.skill), rm(files.workflow), rm(files.subagent)])
        await selectCapabilityTab(sidebar, "Subagents")
        await expect(sidebar.getByText(SUBAGENT_NAME, { exact: true })).toHaveCount(0, { timeout: 30_000 })
        await selectCapabilityTab(sidebar, "Workflows")
        await expect(sidebar.getByText(`${WORKFLOW_NAME}.md`, { exact: true })).toHaveCount(0, { timeout: 30_000 })
        await selectCapabilityTab(sidebar, "Skills")
        await expect(sidebar.getByText(SKILL_NAME, { exact: true })).toHaveCount(0, { timeout: 30_000 })
        await closeCapabilityModal(sidebar)

        await openMcpModal(sidebar)
        await expect(sidebar.getByText(MCP_NAME, { exact: true })).toBeVisible()
        await rm(files.mcp)
        await expect(sidebar.getByText(MCP_NAME, { exact: true })).toHaveCount(0, { timeout: 30_000 })
        await closeMcpModal(sidebar)

        await expect
            .poll(async () => {
                const toggles = await readTaskCapabilityToggles(dlineDocsDir, newTaskId)
                return {
                    skill: toggles.localSkillsToggles[taskResourceId(files.skill)],
                    workflow: toggles.localWorkflowToggles[taskResourceId(files.workflow)],
                    subagent: toggles.localSubagentsToggles[taskResourceId(files.subagent)],
                    mcp: toggles.mcpServers[mcpInternalName],
                }
            })
            .toEqual({ skill: false, workflow: false, subagent: false, mcp: false })
        expect(server.getRequestCount("openai-compatible-chat")).toBe(3)
        await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)

        await e2e.step("Rules edits mark the frozen prompt stale before another API request", async () => {
            await returnToWelcome(sidebar, input)
            await expect(sidebar.getByText("E2E_CAPABILITY_WORKSPACE_DEFAULT_TASK_READY", { exact: false })).toHaveCount(0)
            const previousIds = await taskIds(dlineDocsDir)
            expect(previousIds).toEqual(newTaskIds)

            const rulesV1 = "E2E_PROMPT_INPUT_RULES_V1"
            const rulesV2 = "E2E_PROMPT_INPUT_RULES_V2"
            const rulesDirectory = path.join(workspaceDir, ".agents", "rules")
            const rulesPath = path.join(rulesDirectory, "e2e-prompt-input-freshness.md")
            await mkdir(rulesDirectory, { recursive: true })
            await writeFile(rulesPath, `# Prompt input freshness\n\n${rulesV1}\n`, "utf8")

            server.resetOpenAiMock()
            server.enqueueOpenAiResponses(
                {
                    type: "tool",
                    name: "attempt_completion",
                    arguments: { result: "E2E_PROMPT_INPUT_FRESHNESS_READY" },
                    expectedRequestIncludes: [rulesV1],
                    expectedRequestExcludes: [rulesV2],
                },
                {
                    type: "tool",
                    name: "qna_respond",
                    arguments: { response: "E2E_PROMPT_INPUT_STILL_FROZEN" },
                    expectedRequestIncludes: [rulesV1, "E2E_PROMPT_INPUT_BEFORE_REFRESH"],
                    expectedRequestExcludes: [rulesV2],
                },
                {
                    type: "tool",
                    name: "attempt_completion",
                    arguments: { result: "E2E_PROMPT_INPUT_REFRESH_APPLIED" },
                    expectedRequestIncludes: [rulesV2, "E2E_PROMPT_INPUT_AFTER_REFRESH"],
                    expectedRequestExcludes: [rulesV1],
                },
            )

            const sendRulesInput = async (text: string) => {
                await expect(input).toBeEnabled()
                await input.fill(text)
                await sidebar.getByTestId("send-button").click()
                await expect(sidebar.getByText(text, { exact: true }).first()).toBeVisible()
            }
            await sendRulesInput("Create a frozen prompt using the first Rules version.")
            await expect(sidebar.getByText("E2E_PROMPT_INPUT_FRESHNESS_READY", { exact: false }).last()).toBeVisible({
                timeout: 60_000,
            })
            await expect.poll(() => server.getRequestCount("openai-compatible-chat")).toBe(1)

            const rulesIds = (await taskIds(dlineDocsDir)).filter((id) => !previousIds.includes(id))
            expect(rulesIds).toHaveLength(1)
            const rulesTaskId = rulesIds[0]
            await expect
                .poll(async () => Boolean((await readPromptContext(dlineDocsDir, rulesTaskId)).systemPrompt?.frozen))
                .toBe(true)
            const initialFrozen = (await readPromptContext(dlineDocsDir, rulesTaskId)).systemPrompt?.frozen
            if (!initialFrozen) throw new Error("Initial Rules prompt cache was not persisted")
            expect(initialFrozen.text).toContain(rulesV1)
            expect(initialFrozen.text).not.toContain(rulesV2)

            const rulesRefresh = sidebar.locator("button:has(svg.lucide-refresh-cw)").first()
            const rulesWarning = rulesRefresh.getByTestId("prompt-freshness-warning")
            await expect(rulesRefresh).toBeVisible()
            await expect(rulesWarning).toHaveCount(0)

            await writeFile(rulesPath, `# Prompt input freshness\n\n${rulesV2}\n`, "utf8")
            await expect(rulesWarning).toBeVisible({ timeout: 30_000 })
            expect(server.getRequestCount("openai-compatible-chat")).toBe(1)
            const staleFrozen = (await readPromptContext(dlineDocsDir, rulesTaskId)).systemPrompt?.frozen
            expect(staleFrozen?.refreshedAt).toBe(initialFrozen.refreshedAt)
            expect(staleFrozen?.text).toContain(rulesV1)
            expect(staleFrozen?.text).not.toContain(rulesV2)
            await rulesRefresh.hover()
            await expect(sidebar.getByRole("tooltip").filter({ hasText: "Prompt update available" })).toContainText(
                "Rules changed",
            )

            await sendRulesInput("E2E_PROMPT_INPUT_BEFORE_REFRESH")
            await expect(sidebar.getByText("E2E_PROMPT_INPUT_STILL_FROZEN", { exact: true })).toBeVisible({ timeout: 60_000 })
            await expect.poll(() => server.getRequestCount("openai-compatible-chat")).toBe(2)
            await expect(rulesWarning).toBeVisible()
            const beforeManual = (await readPromptContext(dlineDocsDir, rulesTaskId)).systemPrompt?.frozen
            expect(beforeManual?.refreshedAt).toBe(initialFrozen.refreshedAt)

            await rulesRefresh.click()
            const rulesDialog = sidebar.getByRole("dialog")
            const rulesHeading = rulesDialog.getByRole("heading", { name: "Refresh Prompt Cache", exact: true })
            await expect(rulesHeading).toBeVisible()
            await rulesDialog.getByRole("button", { name: "Confirm", exact: true }).click()
            await expect(rulesHeading).not.toBeVisible()
            await expect
                .poll(async () => (await readPromptContext(dlineDocsDir, rulesTaskId)).systemPrompt?.frozen)
                .toMatchObject({ refreshReason: "manual" })
            const refreshedFrozen = (await readPromptContext(dlineDocsDir, rulesTaskId)).systemPrompt?.frozen
            if (!refreshedFrozen) throw new Error("Manual refresh did not persist the Rules prompt cache")
            expect(refreshedFrozen.refreshedAt).toBeGreaterThan(initialFrozen.refreshedAt)
            expect(refreshedFrozen.text).toContain(rulesV2)
            expect(refreshedFrozen.text).not.toContain(rulesV1)
            await expect(rulesWarning).toHaveCount(0)
            expect(server.getRequestCount("openai-compatible-chat")).toBe(2)

            await sendRulesInput("E2E_PROMPT_INPUT_AFTER_REFRESH")
            await expect(sidebar.getByText("E2E_PROMPT_INPUT_REFRESH_APPLIED", { exact: false }).last()).toBeVisible({
                timeout: 60_000,
            })
            await expect.poll(() => server.getRequestCount("openai-compatible-chat")).toBe(3)
            expect(server.getMockConsumptions("openai-compatible-chat").map(({ contractError }) => contractError)).toEqual([
                undefined,
                undefined,
                undefined,
            ])
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
        })
    },
)

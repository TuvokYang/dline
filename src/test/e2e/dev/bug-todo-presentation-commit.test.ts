import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { readTaskRuntimeState, waitForTaskRelease } from "@e2e/utils/task-instance-store"
import { expect, type Frame } from "@playwright/test"
import { DEFAULT_AUTO_APPROVAL_SETTINGS } from "@shared/AutoApprovalSettings"
import type { ElectronApplication } from "playwright"

async function configure(root: string, overrides: Record<string, unknown> = {}): Promise<void> {
    const file = path.join(root, "data", "settings", "settings.json")
    const settings = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>
    Object.assign(settings, {
        mode: "act",
        focusChainSettings: { enabled: true, remindClineInterval: 6 },
        doubleCheckCompletionEnabled: false,
        useAutoCondense: false,
        enableCheckpointsSetting: false,
        ...overrides,
    })
    await writeFile(file, `${JSON.stringify(settings, null, 2)}\n`, "utf8")
}

async function open(app: ElectronApplication, helper: E2ETestHelper): Promise<Frame> {
    const page = await app.firstWindow()
    await E2ETestHelper.openClineSidebar(page)
    const sidebar = await helper.getSidebar(page)
    await E2ETestHelper.dismissWhatsNewModal(sidebar)
    await helper.signin(sidebar)
    return sidebar
}

async function send(sidebar: Frame, text: string): Promise<void> {
    const input = sidebar.getByTestId("chat-input")
    await expect(input).toBeEnabled({ timeout: 30_000 })
    await input.fill(text)
    await input.press("Enter")
}

async function expectChecklist(sidebar: Frame, title: string, count: string): Promise<void> {
    const header = sidebar.getByRole("button", { name: "Expand focus chain", exact: true })
    await expect(header.getByText(count, { exact: true })).toBeVisible()
    await header.click()
    const checklist = sidebar.getByRole("dialog", { name: title, exact: true })
    await expect(checklist).toBeVisible()
    await checklist.press("Escape")
    await expect(checklist).not.toBeVisible()
}

async function onlyTask(docs: string): Promise<string> {
    return E2ETestHelper.waitForValue(async () => {
        const entries = await readdir(path.join(docs, "tasks"), { withFileTypes: true }).catch(() => [])
        const ids = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
        return ids.length === 1 ? ids[0] : undefined
    }, 30_000)
}

/** Read the test task's actual persisted item states, independently of the runtime parser. */
async function items(docs: string, task: string): Promise<Array<{ text: string; done: boolean }>> {
    const markdown = await readFile(path.join(docs, "tasks", task, `focus_chain_taskid_${task}.md`), "utf8").catch(() => "")
    return [...markdown.matchAll(/^\s*-\s+\[([ xX])\]\s+([^\r\n]+)$/gm)].map((match) => ({
        text: match[2].replace(/ <!-- dline-item: [a-f0-9-]{36} -->$/, "").trim(),
        done: match[1].toLowerCase() === "x",
    }))
}

/** Ignore instructions from previous turns, including earlier completed phases. */
function roundTexts(body: unknown): string[] {
    if (!body || typeof body !== "object" || !("messages" in body) || !Array.isArray(body.messages)) return []
    const start = body.messages.map((message) => message.role).lastIndexOf("assistant") + 1
    return body.messages.slice(start).flatMap((message: unknown) => {
        if (!message || typeof message !== "object" || !("role" in message) || message.role !== "user" || !("content" in message))
            return []
        if (typeof message.content === "string") return [message.content]
        if (!Array.isArray(message.content)) return []
        return message.content.flatMap((part: unknown) =>
            part && typeof part === "object" && "text" in part && typeof part.text === "string" ? [part.text] : [],
        )
    })
}

function latestEnvironment(body: unknown): string {
    const texts = roundTexts(body)
    return texts.filter((text) => text.includes("<environment_details>")).at(-1) ?? ""
}

function completionBlocks(body: unknown): string[] {
    const texts = roundTexts(body)
    expect(texts.join("\n")).not.toMatch(/focus_chain_reminder|kind="(?:completed|progress|slow_item)"/)
    // A rejected repeat also mentions attempt_completion, but does not report the completed item count.
    const blocks = texts.filter((text) => text.includes("attempt_completion") && /\b1 items?\b/.test(text))
    for (const block of blocks) expect(block).not.toContain("<environment_details>")
    return blocks
}

e2e(
    "TODO - make_plan commits full and incremental progress before feedback",
    async ({ dlineDir, dlineDocsDir, helper, openVSCode, server, workspaceDir }) => {
        e2e.setTimeout(180_000)
        await configure(dlineDir)
        server.resetOpenAiMock()
        server.enqueueOpenAiResponses(
            {
                type: "tool",
                id: "plan-full",
                name: "make_plan",
                arguments: {
                    response: "BUG266_PLAN_FIRST",
                    task_progress: "# Presentation plan\n## Steps\n- [ ] Inspect\n- [ ] Verify",
                },
            },
            {
                type: "tool",
                id: "plan-increment",
                name: "make_plan",
                arguments: { response: "BUG266_PLAN_SECOND", task_progress: "- [x] Inspect\n- [ ] Verify" },
            },
            {
                type: "tool",
                id: "plan-forbidden-replace",
                name: "make_plan",
                arguments: {
                    response: "BUG266_PLAN_REPLACEMENT_REFUSED",
                    task_progress: "# Unauthorized replacement\n## Steps\n- [ ] Different work",
                },
            },
        )
        const app = await openVSCode(workspaceDir)
        try {
            const sidebar = await open(app, helper)
            await send(sidebar, "Present the implementation plan and track its steps")
            await expect(sidebar.getByText("BUG266_PLAN_FIRST", { exact: true }).last()).toBeVisible({ timeout: 60_000 })
            const task = await onlyTask(dlineDocsDir)
            // No response is sent until both the persisted state and TODO header are correct.
            await expect
                .poll(() => items(dlineDocsDir, task), { timeout: 10_000 })
                .toEqual([
                    { text: "Inspect", done: false },
                    { text: "Verify", done: false },
                ])
            await expectChecklist(sidebar, "Presentation plan", "0/2")
            expect(server.getMockConsumptions("openai-compatible-chat")).toHaveLength(1)
            await send(sidebar, "Continue planning and report the completed inspection")
            await expect(sidebar.getByText("BUG266_PLAN_SECOND", { exact: true }).last()).toBeVisible({ timeout: 60_000 })
            await expect
                .poll(() => items(dlineDocsDir, task), { timeout: 10_000 })
                .toEqual([
                    { text: "Inspect", done: true },
                    { text: "Verify", done: false },
                ])
            await expectChecklist(sidebar, "Presentation plan", "1/2")
            expect(server.getMockConsumptions("openai-compatible-chat")).toHaveLength(2)
            await send(sidebar, "Present another plan without requesting replacement approval")
            await expect(sidebar.getByText("BUG266_PLAN_REPLACEMENT_REFUSED", { exact: true }).last()).toBeVisible({
                timeout: 60_000,
            })
            expect(await items(dlineDocsDir, task)).toEqual([
                { text: "Inspect", done: true },
                { text: "Verify", done: false },
            ])
            await expectChecklist(sidebar, "Presentation plan", "1/2")
            expect(server.getMockConsumptions("openai-compatible-chat")).toHaveLength(3)
        } finally {
            await app.close()
        }
    },
)

e2e(
    "TODO - approved revisions keep selection and verified progress",
    async ({ dlineDir, dlineDocsDir, helper, openVSCode, server, workspaceDir }) => {
        await configure(dlineDir, {
            autoApprovalSettings: { ...DEFAULT_AUTO_APPROVAL_SETTINGS, ceilings: { focus_chain: "manual_only" } },
        })
        server.resetOpenAiMock()
        server.enqueueOpenAiResponses(
            {
                type: "tool",
                id: "initial",
                name: "read_file",
                arguments: { path: "README.md", task_progress: "# Review\n## Steps\n- [ ] Inspect\n- [ ] Verify" },
            },
            {
                type: "tool",
                id: "propose",
                name: "change_todo_list",
                arguments: { new_plan: "# Review\n- [x] Inspect\n- [ ] Verify" },
            },
            {
                type: "tool",
                id: "confirm",
                name: "change_todo_list",
                arguments: { new_plan: "# Revised\n- [x] Inspect\n- [ ] Optional\n- [ ] Verify" },
                expectedToolResults: [
                    { callId: "propose", contentIncludes: ["actually be complete", "call change_todo_list again"] },
                ],
            },
            {
                type: "tool",
                id: "ready",
                name: "qna_respond",
                arguments: { response: "REVISED_PLAN_READY" },
                expectedToolResults: [{ callId: "confirm", contentIncludes: ["updated"] }],
            },
        )
        const app = await openVSCode(workspaceDir)
        try {
            const sidebar = await open(app, helper)
            await send(sidebar, "Review the workspace and revise the plan")
            const proposal = sidebar.getByTestId("presentation-focus_chain_change")
            await expect(proposal).toContainText("Verify", { timeout: 30000 })
            const approve = sidebar.getByRole("contentinfo").getByRole("button", { name: "Approve", exact: true }).first()
            await approve.click()
            await expect(proposal).toContainText("Optional")
            const task = await onlyTask(dlineDocsDir)
            expect(await items(dlineDocsDir, task)).toEqual([
                { text: "Inspect", done: false },
                { text: "Verify", done: false },
            ])
            await proposal.getByRole("checkbox", { name: "Optional" }).click()
            await approve.click()
            await expect(sidebar.getByText("REVISED_PLAN_READY", { exact: true }).last()).toBeVisible()
            expect(await items(dlineDocsDir, task)).toEqual([
                { text: "Inspect", done: true },
                { text: "Verify", done: false },
            ])
            const calls = server.getMockConsumptions("openai-compatible-chat")
            expect(calls).toHaveLength(4)
            const environment = latestEnvironment(calls[3].requestBody)
            // Removing the section moves Verify to a new line, so the incremental environment reports it too.
            expect(environment).toMatch(/# Revised\s+- \[x\] Inspect\s+- \[ \] Verify\s+CURRENT:\s+- \[ \] Verify/)
            expect(environment).not.toContain("Optional")
            await expect(sidebar.getByText("Approved", { exact: true })).toBeVisible()
            await expect(sidebar.getByText("Auto Approved", { exact: true })).toHaveCount(0)
            expect(JSON.stringify(calls[2].requestBody)).not.toMatch(
                /dline-item:|todoRevision|todoSelectionRequired|second submission|bypass (?:the )?completion check/i,
            )
            await sidebar.getByRole("button", { name: "Expand focus chain" }).click()
            await expect(sidebar.getByRole("button", { name: "Timing details: Inspect" })).toBeVisible()
            await expect(sidebar.getByTestId("todo-archive")).toHaveCount(0)
        } finally {
            await app.close()
        }
    },
)

e2e(
    "TODO - indented completed list accepts the next phase without feedback",
    async ({ dlineDir, dlineDocsDir, helper, openVSCode, server, workspaceDir }) => {
        e2e.setTimeout(180_000)
        await configure(dlineDir)
        server.resetOpenAiMock()
        server.enqueueOpenAiResponses(
            {
                type: "tool",
                id: "seed-indent",
                name: "read_file",
                arguments: { path: "README.md", task_progress: "# Previous phase\n## Steps\n  - [ ] Inspect" },
            },
            {
                type: "tool",
                id: "done-indent",
                name: "read_file",
                arguments: { path: "README.md", task_progress: "- [x] Inspect" },
            },
            {
                type: "tool",
                id: "next-phase",
                name: "make_plan",
                arguments: { response: "BUG266_NEXT_PHASE", task_progress: "# Next phase\n## Steps\n- [ ] Implement" },
            },
            { type: "tool", id: "phase-ready", name: "qna_respond", arguments: { response: "BUG266_PHASE_READY" } },
        )
        const app = await openVSCode(workspaceDir)
        try {
            const sidebar = await open(app, helper)
            await send(sidebar, "Inspect then present the next phase")
            await expect(sidebar.getByText("BUG266_NEXT_PHASE", { exact: true }).last()).toBeVisible({ timeout: 60_000 })
            const task = await onlyTask(dlineDocsDir)
            await expect.poll(() => items(dlineDocsDir, task), { timeout: 10_000 }).toEqual([{ text: "Implement", done: false }])
            const expand = sidebar.getByRole("button", { name: "Expand focus chain" })
            await expect(expand).toContainText("0/1")
            await expect(expand).toContainText("Implement")
            const inspectHistory = async () => {
                await expand.click()
                const archived = sidebar.getByTestId("todo-archive")
                await expect(archived).toHaveCount(1)
                await expect(archived).toContainText("Previous phase")
                await expect(archived.getByText("Steps", { exact: true })).toBeVisible()
                await expect(archived.locator('[data-checked="true"]')).toHaveCount(1)
                await archived.getByRole("button", { name: "Timing details: Inspect" }).click()
                const details = sidebar.getByRole("dialog", { name: "Timing details: Inspect" })
                await expect(details).toContainText(/Completed \d{4}-\d{2}-\d{2}/)
                const completion = await details.getByText(/^Completed /).innerText()
                await details.getByRole("button", { name: "Close timing details" }).press("Escape")
                await expect(details).not.toBeVisible()
                await sidebar.getByRole("button", { name: "Collapse focus chain" }).click()
                return completion
            }
            const completed = await inspectHistory()
            await sidebar.getByRole("button", { name: "Close Task", exact: true }).click()
            await waitForTaskRelease(dlineDocsDir, task)
            await (await app.firstWindow()).getByRole("button", { name: "History", exact: true }).click()
            await sidebar.getByRole("button", { name: "Open Task", exact: true }).click()
            await expect(expand).toContainText("Implement")
            expect(await inspectHistory()).toBe(completed)
            await send(sidebar, "Continue the new phase")
            await expect(sidebar.getByText("BUG266_PHASE_READY", { exact: true }).last()).toBeVisible({ timeout: 60_000 })
            const calls = server.getMockConsumptions("openai-compatible-chat")
            expect(calls).toHaveLength(4)
            expect(completionBlocks(calls[2].requestBody)).toHaveLength(1)
            expect(completionBlocks(calls[3].requestBody)).toEqual([])
        } finally {
            await app.close()
        }
    },
)

e2e(
    "TODO - execute_command checks off only the command that exited successfully",
    async ({ dlineDir, dlineDocsDir, helper, openVSCode, server, workspaceDir }) => {
        e2e.setTimeout(180_000)
        await configure(dlineDir, { autoApprovalSettings: DEFAULT_AUTO_APPROVAL_SETTINGS })
        server.resetOpenAiMock()
        const options = { requires_approval: false, synchronous: true, mute_stdout: true }
        server.enqueueOpenAiResponses(
            {
                type: "tool",
                id: "seed-commands",
                name: "read_file",
                arguments: { path: "README.md", task_progress: "# Checks\n## Steps\n- [ ] Build\n- [ ] Test" },
            },
            {
                type: "tool",
                id: "build",
                name: "execute_command",
                arguments: { ...options, command: 'node -e "process.exit(0)"', task_progress: "- [x] Build\n- [ ] Test" },
            },
            {
                type: "tool",
                id: "test",
                name: "execute_command",
                arguments: { ...options, command: 'node -e "process.exit(7)"', task_progress: "- [x] Test" },
                expectedToolResults: [{ callId: "build", contentIncludes: "exit code 0" }],
            },
            {
                type: "tool",
                id: "commands-done",
                name: "qna_respond",
                arguments: { response: "COMMAND_CHECKS_SETTLED" },
                expectedToolResults: [{ callId: "test", contentIncludes: "exit code 7" }],
            },
        )
        const app = await openVSCode(workspaceDir)
        try {
            const sidebar = await open(app, helper)
            await send(sidebar, "Track the build and test commands separately")
            await expect(sidebar.getByText("COMMAND_CHECKS_SETTLED", { exact: true }).last()).toBeVisible({ timeout: 60_000 })
            const calls = server.getMockConsumptions("openai-compatible-chat")
            expect(calls).toHaveLength(4)
            expect(calls.every((call) => call.contractError === undefined)).toBe(true)
            expect(await items(dlineDocsDir, await onlyTask(dlineDocsDir))).toEqual([
                { text: "Build", done: true },
                { text: "Test", done: false },
            ])
            await expectChecklist(sidebar, "Checks", "1/2")
        } finally {
            await app.close()
        }
    },
)

e2e(
    "TODO - attempt ignores progress and cannot finish its own unchecked list",
    async ({ dlineDir, dlineDocsDir, helper, openVSCode, server, workspaceDir }) => {
        e2e.setTimeout(180_000)
        await configure(dlineDir)
        server.resetOpenAiMock()
        server.enqueueOpenAiResponses(
            {
                type: "tool",
                id: "seed-pending",
                name: "read_file",
                arguments: { path: "README.md", task_progress: "# Completion gate\n## Steps\n- [ ] Verify" },
            },
            {
                type: "tool",
                id: "failed-verification",
                name: "read_file",
                arguments: { path: "missing-verification.txt", task_progress: "- [x] Verify" },
            },
            {
                type: "tool",
                id: "illegal-completion",
                name: "attempt_completion",
                arguments: { result: "BUG266_MUST_NOT_COMPLETE", task_progress: "- [x] Verify" },
                expectedToolResults: [{ callId: "failed-verification", contentIncludes: ["missing-verification.txt"] }],
            },
            { type: "tool", id: "inspect-blocked", name: "qna_respond", arguments: { response: "BUG266_COMPLETION_REFUSED" } },
        )
        const app = await openVSCode(workspaceDir)
        try {
            const sidebar = await open(app, helper)
            await send(sidebar, "Verify the completion gate")
            await expect(sidebar.getByText("BUG266_COMPLETION_REFUSED", { exact: true }).last()).toBeVisible({ timeout: 60_000 })
            const task = await onlyTask(dlineDocsDir)
            expect(await items(dlineDocsDir, task)).toEqual([{ text: "Verify", done: false }])
            await expectChecklist(sidebar, "Completion gate", "0/1")
            await expect(sidebar.getByText(/completion tool ignored an unsupported TODO update/i)).toBeVisible()
            const calls = server.getMockConsumptions("openai-compatible-chat")
            expect(calls).toHaveLength(4)
            expect(calls.every((call) => call.contractError === undefined)).toBe(true)
            // An unchanged checklist can be omitted entirely from the next incremental environment.
            expect(latestEnvironment(calls[1].requestBody)).toContain("- [ ] Verify")
            expect(latestEnvironment(calls[2].requestBody)).not.toContain("- [x] Verify")
        } finally {
            await app.close()
        }
    },
)

e2e(
    "TODO - completed phase reminds on real requests 1 2 8 and 14",
    async ({ dlineDir, dlineDocsDir, helper, openVSCode, server, workspaceDir }) => {
        e2e.setTimeout(180_000)
        await configure(dlineDir)
        server.resetOpenAiMock()
        server.enqueueOpenAiResponses(
            {
                type: "tool",
                id: "cadence-seed",
                name: "read_file",
                arguments: { path: "README.md", task_progress: "# Cadence\n## Steps\n- [ ] Inspect" },
            },
            {
                type: "tool",
                id: "cadence-complete",
                name: "read_file",
                arguments: { path: "README.md", task_progress: "- [x] Inspect" },
            },
            ...Array.from({ length: 13 }, (_, index) => ({
                type: "tool" as const,
                id: `cadence-${index + 1}`,
                name: "read_file",
                arguments: {
                    path: "README.md",
                    start_line: 1,
                    end_line: index + 4,
                    // Neither a rejected repeated completion nor an unchanged full report resets the cadence.
                    ...(index === 2
                        ? { task_progress: "- [x] Inspect" }
                        : index === 4
                          ? { task_progress: "# Cadence\n## Steps\n- [x] Inspect" }
                          : {}),
                },
            })),
            { type: "tool", id: "cadence-end", name: "qna_respond", arguments: { response: "BUG266_CADENCE_RECORDED" } },
        )
        const app = await openVSCode(workspaceDir)
        try {
            const sidebar = await open(app, helper)
            await send(sidebar, "Inspect and continue gathering evidence")
            await expect(sidebar.getByText("BUG266_CADENCE_RECORDED", { exact: true }).last()).toBeVisible({ timeout: 90_000 })
            const task = await onlyTask(dlineDocsDir)
            expect(await items(dlineDocsDir, task)).toEqual([{ text: "Inspect", done: true }])
            const calls = server.getMockConsumptions("openai-compatible-chat")
            expect(calls).toHaveLength(16)
            const reminderRounds = calls
                .slice(2)
                .flatMap((call, index) => completionBlocks(call.requestBody).map(() => index + 1))
            expect(reminderRounds).toEqual([1, 2, 8, 14])
            expect(calls.every((call) => call.contractError === undefined)).toBe(true)
        } finally {
            await app.close()
        }
    },
)

e2e(
    "TODO - YOLO plan carries progress through automatic Act switch",
    async ({ dlineDir, dlineDocsDir, helper, openVSCode, server, workspaceDir }) => {
        e2e.setTimeout(180_000)
        await configure(dlineDir, { mode: "plan", yoloModeToggled: true })
        server.resetOpenAiMock()
        server.enqueueOpenAiResponses(
            {
                type: "tool",
                id: "automatic-plan",
                name: "make_plan",
                arguments: { response: "BUG266_AUTOMATIC_PLAN", task_progress: "# Automatic plan\n## Steps\n- [ ] Implement" },
            },
            { type: "tool", id: "automatic-end", name: "qna_respond", arguments: { response: "BUG266_AUTOMATIC_READY" } },
        )
        const app = await openVSCode(workspaceDir)
        try {
            const sidebar = await open(app, helper)
            await send(sidebar, "Plan then switch automatically to Act")
            await expect(sidebar.getByText("BUG266_AUTOMATIC_READY", { exact: true }).last()).toBeVisible({ timeout: 60_000 })
            const task = await onlyTask(dlineDocsDir)
            expect(await items(dlineDocsDir, task)).toEqual([{ text: "Implement", done: false }])
            await expectChecklist(sidebar, "Automatic plan", "0/1")
            expect(server.getMockConsumptions("openai-compatible-chat")).toHaveLength(2)
        } finally {
            await app.close()
        }
    },
)

for (const restore of [false, true]) {
    e2e(
        `TODO - valid completion warns before feedback and preserves ignored warning in its ${restore ? "restored" : "live"} result`,
        async ({ dlineDir, dlineDocsDir, helper, openVSCode, server, workspaceDir }) => {
            e2e.setTimeout(180_000)
            await configure(dlineDir)
            server.resetOpenAiMock()
            server.enqueueOpenAiResponses(
                {
                    type: "tool",
                    id: "warning-seed",
                    name: "read_file",
                    arguments: { path: "README.md", task_progress: "# Finished work\n## Steps\n- [ ] Verify" },
                },
                {
                    type: "tool",
                    id: "warning-done",
                    name: "read_file",
                    arguments: { path: "README.md", task_progress: "- [x] Verify" },
                },
                {
                    type: "tool",
                    id: "warning-completion",
                    name: "attempt_completion",
                    arguments: {
                        result: "BUG266_VALID_COMPLETION",
                        task_progress: "# Must be ignored\n## Steps\n- [ ] Unrequested",
                    },
                },
                {
                    type: "tool",
                    id: "warning-followup",
                    name: "qna_respond",
                    arguments: { response: "BUG266_WARNING_RETAINED" },
                    expectedToolResults: [{ callId: "warning-completion", contentIncludes: ["task_progress", "ignored"] }],
                },
            )
            const app = await openVSCode(workspaceDir)
            try {
                const sidebar = await open(app, helper)
                await send(sidebar, "Complete the verified work")
                await expect(sidebar.getByText("BUG266_VALID_COMPLETION", { exact: true }).last()).toBeVisible({
                    timeout: 60_000,
                })
                await expect(sidebar.getByText(/completion tool ignored an unsupported TODO update/i)).toBeVisible()
                const task = await onlyTask(dlineDocsDir)
                expect(await items(dlineDocsDir, task)).toEqual([{ text: "Verify", done: true }])
                expect(server.getMockConsumptions("openai-compatible-chat")).toHaveLength(3)
                if (restore) {
                    await sidebar.getByRole("button", { name: "Close Task", exact: true }).click()
                    await waitForTaskRelease(dlineDocsDir, task)
                    const recent = sidebar.getByText("Complete the verified work", { exact: true }).last()
                    await expect(recent).toBeVisible({ timeout: 30_000 })
                    await recent.click()
                    await expect(sidebar.getByRole("button", { name: "Close Task", exact: true })).toBeVisible({
                        timeout: 30_000,
                    })
                }
                await send(sidebar, "Explain the retained result")
                await expect(sidebar.getByText("BUG266_WARNING_RETAINED", { exact: true }).last()).toBeVisible({
                    timeout: 60_000,
                })
                const calls = server.getMockConsumptions("openai-compatible-chat")
                expect(calls).toHaveLength(4)
                expect(calls[3].contractError).toBeUndefined()
                expect(await items(dlineDocsDir, task)).toEqual([{ text: "Verify", done: true }])
            } finally {
                await app.close()
            }
        },
    )
}

e2e(
    "TODO - question and report commit before feedback and restored feedback never replays progress",
    async ({ dlineDir, dlineDocsDir, helper, openVSCode, server, workspaceDir }) => {
        e2e.setTimeout(180_000)
        await configure(dlineDir)
        server.resetOpenAiMock()
        server.enqueueOpenAiResponses(
            {
                type: "tool",
                id: "question-progress",
                name: "ask_followup_question",
                arguments: {
                    question: "BUG266_QUESTION",
                    options: '["Review the results", "Run another check"]',
                    task_progress: "# Interactive work\n## Steps\n- [ ] Inspect\n- [ ] Verify",
                },
            },
            {
                type: "tool",
                id: "report-progress",
                name: "generate_report",
                arguments: {
                    title: "BUG266_REPORT",
                    content: "Inspection evidence",
                    task_progress: "- [x] Inspect\n- [ ] Verify",
                },
            },
            { type: "tool", id: "restored-feedback", name: "qna_respond", arguments: { response: "BUG266_RESTORED_FEEDBACK" } },
        )
        const app = await openVSCode(workspaceDir)
        try {
            const sidebar = await open(app, helper)
            const taskText = "Track question and report lifecycle"
            await send(sidebar, taskText)
            await expect(sidebar.getByText("BUG266_QUESTION", { exact: true }).last()).toBeVisible({ timeout: 60_000 })
            const task = await onlyTask(dlineDocsDir)
            await expect
                .poll(() => items(dlineDocsDir, task))
                .toEqual([
                    { text: "Inspect", done: false },
                    { text: "Verify", done: false },
                ])
            await expectChecklist(sidebar, "Interactive work", "0/2")
            await send(sidebar, "Inspect and report")
            await expect(sidebar.getByText("BUG266_REPORT", { exact: true }).last()).toBeVisible({ timeout: 60_000 })
            await expect
                .poll(() => items(dlineDocsDir, task))
                .toEqual([
                    { text: "Inspect", done: true },
                    { text: "Verify", done: false },
                ])
            await expectChecklist(sidebar, "Interactive work", "1/2")
            await sidebar.getByRole("button", { name: "Close Task", exact: true }).click()
            await waitForTaskRelease(dlineDocsDir, task)
            // An actual external edit while closed must win over the old report's parameters.
            await writeFile(
                path.join(dlineDocsDir, "tasks", task, `focus_chain_taskid_${task}.md`),
                "# User revision\n- [ ] Keep user work\n",
                "utf8",
            )
            const recent = sidebar.getByText(taskText, { exact: true }).last()
            await expect(recent).toBeVisible({ timeout: 30_000 })
            await recent.click()
            await expect(sidebar.getByRole("button", { name: "Close Task", exact: true })).toBeVisible({ timeout: 30_000 })
            await send(sidebar, "Continue from the restored report")
            await expect(sidebar.getByText("BUG266_RESTORED_FEEDBACK", { exact: true }).last()).toBeVisible({ timeout: 60_000 })
            expect(await items(dlineDocsDir, task)).toEqual([{ text: "Keep user work", done: false }])
            await expectChecklist(sidebar, "User revision", "0/1")
            expect(server.getMockConsumptions("openai-compatible-chat")).toHaveLength(3)
        } finally {
            await app.close()
        }
    },
)

for (const cancel of [false, true]) {
    e2e(
        `TODO - parallel progress ${cancel ? "is fenced on cancel" : "commits in block order without holding execution slots"}`,
        async ({ dlineDir, dlineDocsDir, helper, openVSCode, server, workspaceDir }) => {
            e2e.setTimeout(180_000)
            await configure(dlineDir, {
                enableParallelToolCalling: true,
                maxParallelToolCalls: 2,
                autoApprovalSettings: { ...DEFAULT_AUTO_APPROVAL_SETTINGS, ceilings: { edit_workspace: "manual_only" } },
            })
            server.resetOpenAiMock()
            server.enqueueOpenAiResponses(
                {
                    type: "tools",
                    tools: [
                        {
                            id: "ordered-slow",
                            name: "write_to_file",
                            arguments: {
                                path: "ordered-write.txt",
                                content: "approved write\n",
                                task_progress: "# Parallel work\n## Steps\n- [ ] Inspect\n- [ ] Verify",
                            },
                        },
                        {
                            id: "ordered-fast",
                            name: "read_file",
                            arguments: { path: "README.md", task_progress: "- [x] Inspect\n- [ ] Verify" },
                        },
                    ],
                },
                { type: "tool", id: "ordered-end", name: "qna_respond", arguments: { response: "BUG266_PARALLEL_SETTLED" } },
            )
            const app = await openVSCode(workspaceDir)
            try {
                const sidebar = await open(app, helper)
                const taskText = "Run an approval-gated write and inspection in parallel"
                await send(sidebar, taskText)
                const task = await onlyTask(dlineDocsDir)
                // The later read must release its execution slot while the earlier write awaits approval.
                await expect
                    .poll(async () => (await readTaskRuntimeState(dlineDocsDir, task))?.turn.blocks.map((block) => block.phase), {
                        timeout: 30_000,
                    })
                    .toEqual(["awaiting_approval", "completed"])
                expect(await items(dlineDocsDir, task)).toEqual([])
                if (cancel) {
                    await sidebar.getByRole("button", { name: "Close Task", exact: true }).click()
                    await waitForTaskRelease(dlineDocsDir, task)
                    const recent = sidebar.getByText(taskText, { exact: true }).last()
                    await expect(recent).toBeVisible({ timeout: 30_000 })
                    await recent.click()
                    await expect(sidebar.getByRole("button", { name: "Close Task", exact: true })).toBeVisible({
                        timeout: 30_000,
                    })
                    await send(sidebar, "Resume without replaying cancelled progress")
                } else {
                    await sidebar.getByRole("contentinfo").getByRole("button", { name: "Approve", exact: true }).first().click()
                }
                await expect(sidebar.getByText("BUG266_PARALLEL_SETTLED", { exact: true }).last()).toBeVisible({
                    timeout: 60_000,
                })
                expect(await items(dlineDocsDir, task)).toEqual(
                    cancel
                        ? []
                        : [
                              { text: "Inspect", done: true },
                              { text: "Verify", done: false },
                          ],
                )
                if (!cancel) {
                    await expectChecklist(sidebar, "Parallel work", "1/2")
                    expect(await readFile(path.join(workspaceDir, "ordered-write.txt"), "utf8")).toBe("approved write\n")
                } else {
                    await expect(readFile(path.join(workspaceDir, "ordered-write.txt"), "utf8")).rejects.toMatchObject({
                        code: "ENOENT",
                    })
                }
                expect(server.getMockConsumptions("openai-compatible-chat")).toHaveLength(2)
            } finally {
                await app.close()
            }
        },
    )
}

e2e(
    "TODO - failed checklist write preserves committed state and the successful file result",
    async ({ dlineDir, dlineDocsDir, helper, openVSCode, server, workspaceDir }) => {
        e2e.setTimeout(180_000)
        await configure(dlineDir)
        server.resetOpenAiMock()
        server.enqueueOpenAiResponses(
            {
                type: "tool",
                id: "storage-seed",
                name: "make_plan",
                arguments: { response: "BUG266_STORAGE_READY", task_progress: "# Durable work\n## Steps\n- [ ] Inspect" },
            },
            {
                type: "tool",
                id: "storage-read",
                name: "read_file",
                arguments: { path: "README.md", task_progress: "- [x] Inspect" },
            },
            {
                type: "tool",
                id: "storage-end",
                name: "qna_respond",
                arguments: { response: "BUG266_STORAGE_FAILURE_REPORTED" },
                expectedToolResults: [{ callId: "storage-read", contentIncludes: ["# Test Workspace", "TODO update failed"] }],
            },
        )
        const app = await openVSCode(workspaceDir)
        try {
            const sidebar = await open(app, helper)
            await send(sidebar, "Keep the file result when TODO storage fails")
            await expect(sidebar.getByText("BUG266_STORAGE_READY", { exact: true }).last()).toBeVisible({ timeout: 60_000 })
            const task = await onlyTask(dlineDocsDir)
            await expect.poll(() => items(dlineDocsDir, task)).toEqual([{ text: "Inspect", done: false }])
            const file = path.join(dlineDocsDir, "tasks", task, `focus_chain_taskid_${task}.md`)
            const saved = await readFile(file, "utf8")
            await rename(file, `${file}.fixture-backup`)
            await mkdir(file)
            try {
                await send(sidebar, "Read the evidence and report progress")
                await expect(sidebar.getByText("BUG266_STORAGE_FAILURE_REPORTED", { exact: true }).last()).toBeVisible({
                    timeout: 60_000,
                })
                await expectChecklist(sidebar, "Durable work", "0/1")
                expect(await readFile(`${file}.fixture-backup`, "utf8")).toBe(saved)
                const calls = server.getMockConsumptions("openai-compatible-chat")
                expect(calls).toHaveLength(3)
                expect(calls[2].contractError).toBeUndefined()
            } finally {
                await rm(file, { recursive: true })
                await rename(`${file}.fixture-backup`, file)
            }
        } finally {
            await app.close()
        }
    },
)

e2e(
    "TODO - unreadable initial checklist refuses replacement and recovers without losing external edits",
    async ({ dlineDir, dlineDocsDir, helper, openVSCode, server, workspaceDir }) => {
        e2e.setTimeout(180_000)
        await configure(dlineDir)
        server.resetOpenAiMock()
        server.enqueueOpenAiResponses(
            {
                type: "tool",
                id: "load-seed",
                name: "make_plan",
                arguments: {
                    response: "BUG266_LOAD_SEEDED",
                    task_progress: "# Stored work\n## Steps\n- [ ] Inspect\n- [ ] Verify",
                },
            },
            {
                type: "tool",
                id: "load-failed-read",
                name: "read_file",
                arguments: { path: "README.md", task_progress: "# Unsafe replacement\n## Steps\n- [ ] Overwrite" },
            },
            {
                type: "tool",
                id: "load-failed-report",
                name: "qna_respond",
                arguments: { response: "BUG266_LOAD_FAILURE_REPORTED" },
                expectedToolResults: [{ callId: "load-failed-read", contentIncludes: ["# Test Workspace"] }],
            },
            {
                type: "tool",
                id: "load-recovered-plan",
                name: "make_plan",
                arguments: { response: "BUG266_LOAD_RECOVERED", task_progress: "- [x] Inspect\n- [ ] Verify" },
            },
        )
        const app = await openVSCode(workspaceDir)
        try {
            const sidebar = await open(app, helper)
            const taskText = "Recover the unreadable initial checklist safely"
            await send(sidebar, taskText)
            await expect(sidebar.getByText("BUG266_LOAD_SEEDED", { exact: true }).last()).toBeVisible({ timeout: 60_000 })
            const task = await onlyTask(dlineDocsDir)
            await expect
                .poll(() => items(dlineDocsDir, task))
                .toEqual([
                    { text: "Inspect", done: false },
                    { text: "Verify", done: false },
                ])
            await sidebar.getByRole("button", { name: "Close Task", exact: true }).click()
            await waitForTaskRelease(dlineDocsDir, task)
            const file = path.join(dlineDocsDir, "tasks", task, `focus_chain_taskid_${task}.md`)
            const saved = await readFile(file, "utf8")
            await rename(file, `${file}.fixture-backup`)
            await mkdir(file)
            try {
                const recent = sidebar.getByText(taskText, { exact: true }).last()
                await expect(recent).toBeVisible({ timeout: 30_000 })
                await recent.click()
                await expect(sidebar.getByRole("button", { name: "Close Task", exact: true })).toBeVisible({ timeout: 30_000 })
                // The task header can appear before the restored plan accepts feedback.
                await expect(sidebar.getByText("BUG266_LOAD_SEEDED", { exact: true }).last()).toBeVisible()
                await sidebar.getByTestId("chat-input").fill("Read evidence while the TODO storage is unavailable")
                await sidebar.getByTestId("send-button").click()
                await expect(sidebar.getByText("BUG266_LOAD_FAILURE_REPORTED", { exact: true }).last()).toBeVisible({
                    timeout: 60_000,
                })
                expect(await readFile(`${file}.fixture-backup`, "utf8")).toBe(saved)
                expect(await readdir(file)).toEqual([])
                const calls = server.getMockConsumptions("openai-compatible-chat")
                expect(calls).toHaveLength(3)
                expect(calls[2].contractError).toBeUndefined()
            } finally {
                await rm(file, { recursive: true })
                await rename(`${file}.fixture-backup`, file)
            }
            await send(sidebar, "Continue from the repaired stored checklist")
            await expect(sidebar.getByText("BUG266_LOAD_RECOVERED", { exact: true }).last()).toBeVisible({ timeout: 60_000 })
            await expect
                .poll(() => items(dlineDocsDir, task))
                .toEqual([
                    { text: "Inspect", done: true },
                    { text: "Verify", done: false },
                ])
            await expectChecklist(sidebar, "Stored work", "1/2")
            // Recovery must retain the watcher, not just make the next model update work.
            await writeFile(file, "# Recovered user edit\n- [ ] Keep user work\n", "utf8")
            await expectChecklist(sidebar, "Recovered user edit", "0/1")
            expect(server.getMockConsumptions("openai-compatible-chat")).toHaveLength(4)
        } finally {
            await app.close()
        }
    },
)

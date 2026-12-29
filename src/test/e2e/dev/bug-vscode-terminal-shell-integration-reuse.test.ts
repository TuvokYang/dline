import { expectRefill, expectStandby } from "@e2e/utils/background-pool"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { snapshotTaskIds, waitForNewTaskId, waitForTaskRelease } from "@e2e/utils/task-instance-store"
import { expect, type Frame, type Locator, type Page } from "@playwright/test"

interface TerminalEvent {
    readonly index: number
    readonly terminalId: number
}

function terminalCommand(marker: string, exitCode: number): string {
    if (process.platform === "win32") {
        return `Write-Output "${marker}"; & $env:ComSpec /d /c "exit ${exitCode}"`
    }
    return `printf '${marker}\\n'; (exit ${exitCode})`
}

function parseWarmEvents(output: string): TerminalEvent[] {
    return [...output.matchAll(/\[TerminalPool\] operation=warm partition=[a-f0-9]+ terminalId=(\d+) state=ready/g)].map(
        (match) => ({ index: match.index, terminalId: Number(match[1]) }),
    )
}

function parseAcquireEvents(output: string): TerminalEvent[] {
    return [...output.matchAll(/\[TerminalPool\] operation=acquire partition=[a-f0-9]+ terminalId=(\d+) policy=reusable/g)].map(
        (match) => ({ index: match.index, terminalId: Number(match[1]) }),
    )
}

async function watchCards(sidebar: Frame) {
    return sidebar.evaluateHandle(() => {
        const sample = () => {
            const list = document.querySelector<HTMLElement>('[data-virtuoso-scroller="true"]')
            const cards = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="command-card"]'), (card) => {
                const rect = card.getBoundingClientRect()
                const panes = Array.from(card.querySelectorAll<HTMLElement>(".terminal-lines"), (pane) => [
                    pane.offsetHeight,
                    pane.clientHeight,
                    pane.scrollHeight,
                    pane.style.borderBottomWidth,
                ])
                return { status: card.dataset.status, y: Math.round(rect.top), height: Math.round(rect.height), panes }
            })
            const done = document.querySelector('[data-testid="completion-output-scroll"]')?.getBoundingClientRect()
            return {
                cards,
                completion: done && Math.round(done.top),
                scroll: list && Math.round(list.scrollTop),
                height: list?.scrollHeight,
                viewport: list?.clientHeight,
            }
        }
        const frames: ReturnType<typeof sample>[] = []
        let id: number
        const capture = () => {
            frames.push(sample())
            id = requestAnimationFrame(capture)
        }
        capture()
        return async () => {
            const start = frames.length
            while (frames.length < start + 45) await new Promise(requestAnimationFrame)
            cancelAnimationFrame(id)
            return frames
        }
    })
}

async function openTerminalSettings(page: Page, sidebar: Frame): Promise<void> {
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await expect(sidebar.getByRole("heading", { name: "Model Configuration" })).toBeVisible({ timeout: 30_000 })
    await sidebar.getByTestId("tab-terminal").click()
    await expect(sidebar.getByText("Enable aggressive terminal reuse", { exact: true })).toBeVisible()
}

async function selectOption(sidebar: Frame, dropdown: Locator, value: string, label: string): Promise<void> {
    await dropdown.click()
    await sidebar.getByRole("option", { name: label, exact: true }).click()
    await expect.poll(() => dropdown.evaluate((element) => (element as HTMLSelectElement).value)).toBe(value)
}

async function setProductionShellIntegrationTimeout(sidebar: Frame): Promise<void> {
    const input = sidebar
        .getByText("Shell integration timeout (seconds)", { exact: true })
        .locator("..")
        .locator("vscode-text-field input")
    await input.fill("4")
    await input.blur()
    await expect(input).toHaveValue("4")
}

e2e(
    "VS Code terminal captures the first command and reuses one healthy terminal at the production timeout",
    async ({ helper, page, server, sidebar, userDataDir, dlineDocsDir }, testInfo) => {
        e2e.setTimeout(300_000)
        await helper.signin(sidebar)
        await openTerminalSettings(page, sidebar)
        await selectOption(sidebar, sidebar.locator("#terminal-execution-mode"), "vscodeTerminal", "VS Code Terminal")
        if (process.platform === "win32") {
            await selectOption(sidebar, sidebar.locator("#default-terminal-profile"), "powershell-legacy", "Windows PowerShell")
        }
        await setProductionShellIntegrationTimeout(sidebar)
        await sidebar.getByRole("button", { name: "Done", exact: true }).click()
        await expect(sidebar.getByTestId("chat-input")).toBeVisible()

        const commands = [
            { id: "first", marker: "E2E_TERMINAL_CAPTURE_FIRST", exitCode: 7 },
            { id: "second", marker: "E2E_TERMINAL_CAPTURE_SECOND", exitCode: 0 },
            { id: "third", marker: "E2E_TERMINAL_CAPTURE_THIRD", exitCode: 0 },
        ].map((entry) => ({ ...entry, command: terminalCommand(entry.marker, entry.exitCode) }))
        const windows = process.platform === "win32"
        const setOwner = windows ? '$env:DLINE_E2E_OWNER = "first"' : "export DLINE_E2E_OWNER=first"
        commands[0].command = `${setOwner}; ${commands[0].command}`
        commands[2].command = windows
            ? `if ($env:DLINE_E2E_OWNER -ne "first") { throw "Lost task state" }; ${commands[2].command}`
            : `test "$DLINE_E2E_OWNER" = first && { ${commands[2].command}; }`

        server.resetOpenAiMock()
        server.enqueueOpenAiResponses(
            {
                type: "tool",
                id: `call_terminal_${commands[0].id}`,
                name: "execute_command",
                arguments: {
                    command: commands[0].command,
                    workdirectory: ".",
                    requires_approval: true,
                    synchronous: true,
                    timeout: 60,
                },
            },
            {
                type: "tool",
                id: `call_terminal_${commands[1].id}`,
                name: "execute_command",
                arguments: {
                    command: commands[1].command,
                    workdirectory: ".",
                    requires_approval: true,
                    synchronous: true,
                    timeout: 60,
                },
                expectedToolResults: [
                    {
                        callId: `call_terminal_${commands[0].id}`,
                        contentIncludes: [commands[0].marker, "Command failed with exit code 7."],
                    },
                ],
            },
            {
                type: "tool",
                id: `call_terminal_${commands[2].id}`,
                name: "execute_command",
                arguments: {
                    command: commands[2].command,
                    workdirectory: ".",
                    requires_approval: true,
                    synchronous: true,
                    timeout: 60,
                },
                expectedToolResults: [
                    {
                        callId: `call_terminal_${commands[1].id}`,
                        contentIncludes: [commands[1].marker, "Command executed successfully (exit code 0)."],
                    },
                ],
            },
            {
                type: "tool",
                id: "call_terminal_reuse_complete",
                name: "attempt_completion",
                arguments: { result: "E2E_TERMINAL_REUSE_COMPLETE" },
                expectedToolResults: [
                    {
                        callId: `call_terminal_${commands[2].id}`,
                        contentIncludes: [commands[2].marker, "Command executed successfully (exit code 0)."],
                    },
                ],
            },
        )

        const before = await snapshotTaskIds(dlineDocsDir)
        const input = sidebar.getByTestId("chat-input")
        await input.fill("Run the three foreground terminal capture and reuse checks.")
        await sidebar.getByTestId("send-button").click()

        const probe = await watchCards(sidebar)
        for (let commandNumber = 1; commandNumber <= commands.length; commandNumber++) {
            const approve = sidebar.getByText("Approve", { exact: true }).last()
            await expect(approve).toBeVisible({ timeout: 60_000 })
            if (commandNumber === 1) {
                expect(await E2ETestHelper.readDlineOutput(userDataDir)).not.toContain("[TerminalPool] operation=warm_start")
            }
            await approve.click()
            await expect.poll(() => server.openAiRequestCount, { timeout: 90_000 }).toBe(commandNumber + 1)
            const received = server.getMockConsumptions()[commandNumber]
            expect(received.contractError).toBeUndefined()
            const messages = (received.requestBody as { messages: { role: string; content: unknown }[] }).messages
            const latest = JSON.stringify(messages.filter(({ role }) => role === "tool").at(-1)?.content)
            expect(latest).toContain(commands[commandNumber - 1].marker)
            expect(latest).not.toMatch(/__DLINE_INTERNAL_|DLINE_READY|DLINE_BASH_STREAM/)
            for (const previous of commands.slice(0, commandNumber - 1)) expect(latest).not.toContain(previous.marker)
        }
        await expect(sidebar.getByText("E2E_TERMINAL_REUSE_COMPLETE", { exact: false }).last()).toBeVisible({
            timeout: 60_000,
        })

        // Visibility alone can be true while the completion is still below the scroller.
        await expect(sidebar.getByTestId("completion-output-scroll")).toBeInViewport({ ratio: 1 })
        const frames = await probe.evaluate((finish) => finish())
        await probe.dispose()
        await testInfo.attach("card-frames", { body: JSON.stringify(frames), contentType: "application/json" })
        const settled = frames.slice(-40)
        const positions = settled.map((frame) => frame.completion!)
        const last = settled.at(-1)!
        expect(Math.abs(last.height! - last.viewport! - last.scroll!)).toBeLessThanOrEqual(1)
        expect(settled.every((frame) => frame.completion !== undefined && frame.cards.length === 3)).toBe(true)
        const changes = settled.filter((frame, i) => i === 0 || JSON.stringify(frame) !== JSON.stringify(settled[i - 1]))
        console.log("Card frames", frames.length, "settled changes", changes.length - 1, JSON.stringify(changes.slice(0, 4)))
        expect(Math.max(...positions) - Math.min(...positions)).toBeLessThanOrEqual(1)
        for (const index of commands.keys()) {
            const heights = settled.map(({ cards }) => cards[index].height)
            expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(1)
        }
        const offsets = settled.map(({ scroll }) => scroll!)
        expect(Math.max(...offsets) - Math.min(...offsets)).toBeLessThanOrEqual(1)
        const output = await E2ETestHelper.readDlineOutput(userDataDir)
        const acquires = parseAcquireEvents(output).slice(-commands.length)
        expect(acquires).toHaveLength(commands.length)
        expect(new Set(acquires.map((event) => event.terminalId)).size).toBe(1)

        const launches = [...output.matchAll(/\[TerminalPool\] operation=warm_start partition=[a-f0-9]+ terminalId=(\d+)/g)]
        expect(launches.map((event) => Number(event[1]))).toEqual([acquires[0].terminalId])
        expect(parseWarmEvents(output).map((event) => event.terminalId)).toEqual([acquires[0].terminalId])
        const firstAcquireIndex = acquires[0].index
        const replacementWarmEvents = parseWarmEvents(output).filter((event) => event.index > firstAcquireIndex)
        expect(replacementWarmEvents, "sequential reusable commands must not prewarm and discard replacement terminals").toEqual(
            [],
        )
        expect(output).not.toContain("[TerminalPool] operation=fallback")
        expect(output).not.toContain("[TerminalPerf] phase=capability_failure")
        expect(output).not.toContain("[BackgroundPool] operation=ready")
        const terminal = page.getByRole("textbox", { name: /^Terminal \d+, Dline/ })
        await expect(terminal).not.toBeVisible()
        await sidebar.getByTestId("command-card").last().getByRole("button", { name: "Show terminal", exact: true }).click()
        // Inspect the terminal's own rendered buffer, not the filtered tool result.
        await testInfo.attach("terminal-panel", { body: await page.screenshot(), contentType: "image/png" })
        const taskId = await waitForNewTaskId(dlineDocsDir, before)
        await expect(terminal).toHaveAccessibleName(new RegExp(`^Terminal \\d+, Dline ${taskId}\\b`))
        await terminal.focus()
        await expect(terminal).toBeFocused()
        await terminal.press("ControlOrMeta+f")
        // Each retained terminal keeps its own search widget, including the last match count.
        const find = page.getByRole("textbox", { name: "Find", exact: true })
        const matches = page.getByText(/^(\d+) of (\d+)$/).filter({ visible: true })
        const noResults = page.getByText("No results", { exact: true }).filter({ visible: true })
        for (const [index, { marker }] of commands.entries()) {
            await find.fill(marker)
            await expect(matches).toBeVisible()
            await find.fill(["__DLINE_INTERNAL_", "DLINE_READY", "__dline_exit_code"][index])
            await expect(noResults).toBeVisible()
        }
        await page.keyboard.press("Escape")

        const close = sidebar.getByRole("button", { name: "Close Task", exact: true })
        await close.click()
        await expect(close).toHaveCount(0)
        await waitForTaskRelease(dlineDocsDir, taskId)
        const existing = await snapshotTaskIds(dlineDocsDir)
        server.resetOpenAiMock()
        server.enqueueOpenAiResponses(
            {
                type: "tool",
                id: "call_handoff",
                name: "execute_command",
                arguments: {
                    command: windows
                        ? 'if ($env:DLINE_E2E_OWNER) { throw "Leaked task state" }; Write-Output "E2E_ISOLATED"'
                        : 'test -z "$DLINE_E2E_OWNER" && echo E2E_ISOLATED',
                    workdirectory: ".",
                    synchronous: true,
                    requires_approval: true,
                },
            },
            {
                type: "tool",
                id: "call_handoff_complete",
                name: "attempt_completion",
                arguments: { result: "E2E_HANDOFF_COMPLETE" },
                expectedToolResults: [{ callId: "call_handoff", contentIncludes: ["E2E_ISOLATED", "exit code 0"] }],
                expectedRequestExcludes: commands.map(({ marker }) => marker),
            },
        )
        await input.fill("Run a command in a different task.")
        await input.press("Enter")
        await sidebar.getByText("Approve", { exact: true }).last().click()
        // This task starts its own shell. Use the same startup boundary as the first task.
        await expect.poll(() => server.openAiRequestCount, { timeout: 90_000 }).toBe(2)
        expect(server.getMockConsumptions()[1].contractError).toBeUndefined()
        await expect(sidebar.getByText("E2E_HANDOFF_COMPLETE").last()).toBeVisible()
        const nextId = await waitForNewTaskId(dlineDocsDir, existing)
        expect(nextId).not.toBe(taskId)
        const tab = (id: string) => page.getByRole("listitem", { name: new RegExp(`^Terminal \\d+ Dline ${id}\\b`) })
        await expect(tab(taskId)).toBeVisible()
        await expect(tab(nextId)).toBeVisible()
        // The original tab remains selected until the user explicitly reveals the new task's shell.
        await expect(terminal).toHaveAccessibleName(new RegExp(`^Terminal \\d+, Dline ${taskId}\\b`))
        await sidebar.getByTestId("command-card").last().getByRole("button", { name: "Show terminal", exact: true }).click()
        await expect(terminal).toHaveAccessibleName(new RegExp(`^Terminal \\d+, Dline ${nextId}\\b`))
        const handoff = await E2ETestHelper.readDlineOutput(userDataDir)
        const nextTerminal = parseAcquireEvents(handoff).at(-1)!.terminalId
        expect(nextTerminal).not.toBe(acquires[0].terminalId)
        expect(parseWarmEvents(handoff).map((event) => event.terminalId)).toEqual([acquires[0].terminalId, nextTerminal])
        expect(handoff).not.toContain("[TerminalPool] operation=fallback")
        await testInfo.attach("terminal-isolation", { body: await page.screenshot(), contentType: "image/png" })
        await terminal.focus()
        await terminal.press("ControlOrMeta+f")
        await find.fill("E2E_ISOLATED")
        await expect(matches).toBeVisible()
        await find.fill(commands[0].marker)
        await expect(noResults).toBeVisible()
        await page.keyboard.press("Escape")

        // Closing the second shell should uncover the original live session, not create a replacement.
        await terminal.focus()
        await E2ETestHelper.runCommandPalette(page, "Terminal: Kill the Active Terminal Instance")
        await expect(terminal).toHaveAccessibleName(new RegExp(`^Terminal \\d+, Dline ${taskId}\\b`))
        const previousCard = sidebar.getByTestId("command-card").last()
        await previousCard.getByRole("button", { name: "Show terminal", exact: true }).click()
        await expect(previousCard.getByTestId("command-terminal-unavailable")).toBeVisible()
        await terminal.focus()
        await terminal.press("ControlOrMeta+f")
        await find.fill(commands[0].marker)
        await expect(matches).toBeVisible()
        await page.keyboard.press("Escape")
        await openTerminalSettings(page, sidebar)
        await selectOption(sidebar, sidebar.locator("#terminal-execution-mode"), "backgroundExec", "Background Exec")
        await sidebar.getByRole("button", { name: "Done", exact: true }).click()
        const standby = await expectStandby(userDataDir)
        server.enqueueOpenAiResponses(
            {
                type: "tool",
                id: "call_external_pid",
                name: "execute_command",
                arguments: {
                    command: process.platform === "win32" ? 'Write-Output "external:$PID"' : 'echo "external:$$"',
                    workdirectory: ".",
                    synchronous: true,
                    requires_approval: true,
                },
            },
            {
                type: "tool",
                id: "call_external_complete",
                name: "attempt_completion",
                arguments: { result: "E2E_EXTERNAL_COMPLETE" },
                expectedToolResults: [{ callId: "call_external_pid", contentIncludes: ["external:", "exit code 0"] }],
            },
        )
        await input.fill("Run the external command in this task.")
        await sidebar.getByTestId("send-button").click()
        const approve = sidebar.getByText("Approve", { exact: true }).last()
        await expect(approve).toBeVisible({ timeout: 60_000 })
        expect(await expectStandby(userDataDir)).toEqual(standby)
        await approve.click()
        await expect(sidebar.getByText("E2E_EXTERNAL_COMPLETE", { exact: false }).last()).toBeVisible({ timeout: 60_000 })
        const pid = await expectRefill(userDataDir, standby)
        const card = sidebar.getByTestId("command-card").last()
        await expect(card.getByTestId("command-execution-mode")).toHaveText("Foreground")
        await card.getByRole("button", { name: /external:/ }).click()
        await expect(card.getByTestId("command-output-scroll")).toContainText(`external:${pid}`)
        expect(parseAcquireEvents(await E2ETestHelper.readDlineOutput(userDataDir))).toHaveLength(commands.length + 1)
        await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
    },
)

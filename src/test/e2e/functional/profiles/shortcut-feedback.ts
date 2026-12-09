import type { ClineApiServerMock } from "@e2e/fixtures/server"
import { type ComposerTextReaderWindow, installComposerTextReader } from "@e2e/utils/composer"
import { sendTask } from "@e2e/utils/task-tool-fixture"
import { expect, type Frame } from "@playwright/test"

async function startEchoObserver(sidebar: Frame, marker: string): Promise<void> {
    await installComposerTextReader(sidebar)
    await sidebar.evaluate((submittedText) => {
        const scope = window as typeof window &
            ComposerTextReaderWindow & {
                __dlineEchoOverlap?: boolean
                __dlineEchoFrames?: number
                __dlineEchoObserver?: number
            }
        const readDraft = scope.__dlineE2EComposerText
        if (!readDraft) throw new Error("composer text reader is not installed")
        if (scope.__dlineEchoObserver !== undefined) cancelAnimationFrame(scope.__dlineEchoObserver)
        scope.__dlineEchoOverlap = false
        scope.__dlineEchoFrames = 0
        // Feedback and composer clear in separate renders, so one frame of overlap is a normal
        // intermediate state. Only an overlap that survives a second rendered frame is a defect.
        const checkForOverlap = () => {
            const input = document.querySelector('[data-testid="chat-input"]')
            const echoedFeedback = Array.from(
                document.querySelectorAll('[data-testid="direct-user-input"], [data-testid="queued-user-input"]'),
            ).some((element) => element.textContent?.includes(submittedText))
            if (echoedFeedback && input && readDraft(input) === submittedText) {
                scope.__dlineEchoFrames = (scope.__dlineEchoFrames ?? 0) + 1
                if ((scope.__dlineEchoFrames ?? 0) >= 2) scope.__dlineEchoOverlap = true
            } else {
                scope.__dlineEchoFrames = 0
            }
        }
        const tick = () => {
            checkForOverlap()
            scope.__dlineEchoObserver = requestAnimationFrame(tick)
        }
        scope.__dlineEchoObserver = requestAnimationFrame(tick)
    }, marker)
}

async function stopEchoObserver(sidebar: Frame): Promise<{ inputValue: string; overlap: boolean }> {
    return sidebar.evaluate(() => {
        const scope = window as typeof window &
            ComposerTextReaderWindow & {
                __dlineEchoOverlap?: boolean
                __dlineEchoFrames?: number
                __dlineEchoObserver?: number
            }
        if (scope.__dlineEchoObserver !== undefined) cancelAnimationFrame(scope.__dlineEchoObserver)
        const input = document.querySelector('[data-testid="chat-input"]')
        const result = {
            inputValue: input && scope.__dlineE2EComposerText ? scope.__dlineE2EComposerText(input) : "",
            overlap: scope.__dlineEchoOverlap === true,
        }
        delete scope.__dlineEchoObserver
        delete scope.__dlineEchoOverlap
        delete scope.__dlineEchoFrames
        return result
    })
}

export async function checkAcceptedFeedback(sidebar: Frame, server: ClineApiServerMock): Promise<void> {
    const enterPrompt = "E2E_ECHO_CLEAR_ENTER_PROMPT"
    const mousePrompt = "E2E_ECHO_CLEAR_MOUSE_PROMPT"
    const keyboardPrompt = "E2E_ECHO_CLEAR_KEYBOARD_PROMPT"
    const enterFeedback = "E2E_ECHO_CLEAR_ENTER_FEEDBACK"
    const mouseFeedback = "E2E_ECHO_CLEAR_MOUSE_FEEDBACK"
    const keyboardFeedback = "E2E_ECHO_CLEAR_KEYBOARD_FEEDBACK"
    const done = "E2E_ECHO_CLEAR_DONE"
    server.enqueueOpenAiResponses(
        { type: "tool", name: "qna_respond", arguments: { response: enterPrompt } },
        { type: "tool", name: "qna_respond", arguments: { response: mousePrompt }, expectedRequestIncludes: [enterFeedback] },
        { type: "tool", name: "qna_respond", arguments: { response: keyboardPrompt }, expectedRequestIncludes: [mouseFeedback] },
        { type: "tool", name: "attempt_completion", arguments: { result: done }, expectedRequestIncludes: [keyboardFeedback] },
    )
    await sendTask(sidebar, "E2E_ECHO_CLEAR_TASK")
    const input = sidebar.getByTestId("chat-input")

    async function submitFeedback(prompt: string, marker: string, submit: () => Promise<void>) {
        await expect(sidebar.getByText(prompt, { exact: true })).toBeVisible({ timeout: 60_000 })
        await input.fill(marker)
        await startEchoObserver(sidebar, marker)
        await submit()
        const feedback = sidebar.getByTestId(/^(?:user|queued)-input-markdown-scroll$/).filter({ hasText: marker })
        await expect(feedback).toHaveCount(1)
        await expect(feedback).toHaveText(marker)
        expect(await stopEchoObserver(sidebar)).toEqual({ inputValue: "", overlap: false })
    }

    await submitFeedback(enterPrompt, enterFeedback, () => input.press("Enter"))
    await submitFeedback(mousePrompt, mouseFeedback, () => sidebar.getByTestId("send-button").click())
    await submitFeedback(keyboardPrompt, keyboardFeedback, async () => {
        const sendButton = sidebar.getByRole("button", { name: "Send message", exact: true })
        await input.press("Tab")
        await expect(sendButton).toBeFocused()
        await sendButton.press("Space")
    })
    await expect(sidebar.getByText(done, { exact: false }).last()).toBeVisible({ timeout: 60_000 })
}

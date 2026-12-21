import { folderE2e } from "@e2e/utils/folder-host"
import { sendTask } from "@e2e/utils/task-tool-fixture"
import { expect } from "@playwright/test"

folderE2e("keeps a pasted screenshot preview through queue changes", async ({ folderHost, server }) => {
    const { sidebar } = folderHost
    server.resetOpenAiMock()
    server.enqueueOpenAiResponses({
        type: "tool",
        name: "attempt_completion",
        arguments: { result: "Queue preview checked." },
        holdUntilReleased: "preview-queue",
    })
    await sendTask(sidebar, "Wait for a queued attachment.")
    await expect.poll(() => server.openAiRequestCount).toBe(1)
    try {
        const input = sidebar.getByTestId("chat-input")
        await input.fill("Inspect screenshot")
        await input.press("ControlOrMeta+End")
        await input.evaluate(async (editor) => {
            const canvas = document.createElement("canvas")
            canvas.width = 120
            canvas.height = 80
            canvas.getContext("2d")!.fillRect(10, 10, 50, 40)
            const png = await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!)))
            const clipboardData = new DataTransfer()
            clipboardData.items.add(new File([png], "screenshot.png", { type: "image/png" }))
            editor.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }))
        })
        await expect(input.locator('[data-composer-atom][data-status="ready"]')).toHaveCount(1)
        await input.press("Enter")
        await sidebar.getByTestId("input-queue-toggle").click()
        const entry = sidebar.getByTestId("input-queue-overlay").getByRole("option")
        await expect(entry).toContainText("Inspect screenshot")
        const photo = entry.getByRole("img")
        await expect(photo).toBeVisible()
        await expect.poll(() => photo.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(120)
        await photo.hover()
        await expect(sidebar.getByRole("tooltip")).toBeVisible()
        await entry.locator('[data-testid^="input-queue-pause-"]').click()
        await expect(entry).toHaveAttribute("data-paused", "true")
        await entry.locator('[data-testid^="input-queue-send-"]').click()
        await expect(entry).toHaveAttribute("data-mode", "steering")
        await expect(photo).toBeVisible()
        await entry.locator('[data-testid^="input-queue-remove-"]').click()
        await expect(sidebar.getByTestId("input-queue-toggle")).toHaveCount(0)
        expect(server.openAiRequestCount).toBe(1)
    } finally {
        server.releaseResponseGate("preview-queue")
    }
    await expect(sidebar.getByText("Queue preview checked.", { exact: true })).toBeVisible()
})

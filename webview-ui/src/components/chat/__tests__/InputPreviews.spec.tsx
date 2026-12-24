import type { UiMessage } from "@shared/ExtensionMessage"
import type { SemanticInputDocument, SemanticResourceRef } from "@shared/input-semantics/document"
import { ADMITTED_SUBMISSION, submittedInputRow, submittedRowFields } from "@shared/input-semantics/submitted-input"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { InputQueuePanel } from "../input/InputQueuePanel"
import { resetResourceThumbnailsForTesting } from "../input/semantic-composer/resource-thumbnails"
import { StickyUserMessage } from "../task-header/StickyUserMessage"
import TaskHeader from "../task-header/TaskHeader"

const read = vi.hoisted(() => vi.fn())
const openResource = vi.hoisted(() => vi.fn().mockResolvedValue({}))
const openImage = vi.hoisted(() => vi.fn().mockResolvedValue({}))
const state = vi.hoisted(() => ({
    expandTaskHeader: false,
    setExpandTaskHeader: vi.fn(),
    focusChainSettings: { enabled: false },
    taskViewState: { taskId: "task", taskInstanceId: "opening" },
}))
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => state }))
vi.mock("@/services/grpc-client", () => ({
    FileServiceClient: { readInputResourceImage: read, openInputResource: openResource, openImage },
}))
vi.mock("@/config/platform.config", () => ({ PLATFORM_CONFIG: { type: 0 }, PlatformType: { VSCODE: 0 } }))
vi.mock("../task-header/ContextWindow", () => ({ default: () => null }))
vi.mock("../task-header/SpawnedTasksBar", () => ({ default: () => null }))
vi.mock("../task-header/buttons/RefreshPromptButton", () => ({ default: () => null }))

const image: SemanticResourceRef = {
    resourceId: "image-a",
    expectedContentHash: "a".repeat(64),
    byteLength: 3,
    mediaType: "image/png",
    generation: 2,
    owner: { kind: "task", taskId: "task" },
}
function documentOf(ref: SemanticResourceRef): SemanticInputDocument {
    return {
        schemaVersion: 1,
        parserVersion: "1",
        catalogRevision: "1",
        documentId: "entry",
        rawText: "[shot.png] check",
        nodes: [
            { kind: "image", resourceId: ref.resourceId, entityId: "node-1", displayName: "shot.png" },
            { kind: "text", text: " check" },
        ],
        resources: [ref],
    }
}
const legacy = "data:image/png;base64,AQID"
function queue(ref: SemanticResourceRef | undefined, syncing: boolean) {
    const entry = {
        id: "one",
        text: "check",
        images: [legacy, "https://example.invalid/image.png"],
        files: [],
        syncing,
        semanticInput: ref && documentOf(ref),
    }
    return (
        <InputQueuePanel
            entries={[{ ...entry, mode: "steering" }]}
            onCancelEdit={vi.fn()}
            onEdit={vi.fn()}
            onRemove={vi.fn()}
            onReorder={vi.fn()}
            onToggleMode={vi.fn()}
        />
    )
}
function header(task: UiMessage) {
    return (
        <TaskHeader
            doesModelSupportPromptCache={false}
            onClose={vi.fn()}
            task={task}
            taskId="task"
            tokensIn={0}
            tokensOut={0}
            totalCost={0}
        />
    )
}

beforeEach(() => {
    state.expandTaskHeader = false
    read.mockReset().mockResolvedValue({ data: Uint8Array.of(1, 2, 3), mimeType: "image/png" })
    vi.stubGlobal(
        "URL",
        class extends URL {
            static createObjectURL(blob: Blob) {
                return `blob:verified-${blob.size}`
            }
        },
    )
})
afterEach(() => {
    resetResourceThumbnailsForTesting()
    vi.unstubAllGlobals()
})

it("shows the queued image in place and keeps the sync guard until acknowledgement", async () => {
    const user = userEvent.setup()
    const view = render(queue(image, true))
    await user.click(screen.getByTestId("input-queue-toggle"))
    const body = screen.getByTestId("input-queue-markdown-one")
    await waitFor(() => expect(body.querySelector("img")).toHaveAttribute("src", "blob:verified-3"))
    expect(body).toHaveTextContent("check")
    expect(screen.getByTestId("input-queue-edit-one")).toBeDisabled()
    view.rerender(queue({ ...image }, false))
    expect(screen.getByTestId("input-queue-edit-one")).toBeEnabled()
    expect(screen.getByTestId("input-queue-entry-one").querySelectorAll("img")).toHaveLength(1)
    const chip = body.querySelector<HTMLElement>("[data-resource-chip]")!
    expect(chip.tagName).toBe("BUTTON")
    await user.hover(chip)
    expect(await screen.findByRole("tooltip")).toHaveAccessibleName(/shot\.png/)
    await user.click(chip)
    expect(openResource.mock.calls[0][0].ref).toMatchObject({ resourceId: image.resourceId, generation: image.generation })
    expect(openImage).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(1)
})

it("previews a legacy data image without loading URLs or treating it as a task resource", async () => {
    const user = userEvent.setup()
    render(queue(undefined, false))
    await user.click(screen.getByTestId("input-queue-toggle"))
    const row = screen.getByTestId("input-queue-entry-one")
    expect(row.querySelectorAll("img")).toHaveLength(1)
    const photo = row.querySelector("img")!
    expect(photo).toHaveAttribute("src", legacy)
    await user.click(photo)
    expect(openImage).toHaveBeenCalledWith(expect.objectContaining({ value: legacy }))
    expect(read).not.toHaveBeenCalled()
    expect(screen.getByTestId("input-queue-remove-one")).toBeEnabled()
})

it("retries a failed draft preview when a retained queue entry receives its task reference", async () => {
    const user = userEvent.setup()
    read.mockRejectedValueOnce(new Error("draft released"))
    const view = render(queue({ ...image, owner: { kind: "draft", draftId: "draft" }, generation: 1 }, true))
    await user.click(screen.getByTestId("input-queue-toggle"))
    const body = screen.getByTestId("input-queue-markdown-one")
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1))
    expect(body.querySelector("img")).toBeNull()
    view.rerender(queue(image, false))
    await waitFor(() => expect(body.querySelector("img")).toHaveAttribute("src", "blob:verified-3"))
    expect(read.mock.calls[1][0].ref.generation).toBe(2)
})

it("preserves one thumbnail in collapsed and expanded titles and in the sticky navigation button", async () => {
    const row = submittedInputRow([{ semanticInput: documentOf(image) }], ADMITTED_SUBMISSION)
    const task: UiMessage = { ts: 1, type: "say", say: "task", ...submittedRowFields(row) }
    const view = render(header(task))
    const photo = () => view.container.querySelector("[data-resource-chip] img")
    await waitFor(() => expect(photo()).toHaveAttribute("src", "blob:verified-3"))
    state.expandTaskHeader = true
    view.rerender(header(task))
    expect(view.container.querySelectorAll("img")).toHaveLength(1)
    const navigate = vi.fn()
    view.rerender(<StickyUserMessage isVisible lastUserMessage={task} onScrollToMessage={navigate} />)
    expect(photo()).toHaveAttribute("src", "blob:verified-3")
    expect(view.container.querySelector("button button")).toBeNull()
    fireEvent.click(photo()!)
    expect(navigate).toHaveBeenCalledOnce()
    fireEvent.error(photo()!)
    expect(photo()).toBeNull()
    expect(view.container).toHaveTextContent("PNG")
    expect(read).toHaveBeenCalledTimes(1)
})

it("keeps unbound historical chips and plain titles readable without fetching arbitrary resources", () => {
    const task: UiMessage = { ts: 2, type: "say", say: "task", text: "[shot.png]" }
    const segments = [{ role: "resource" as const, text: task.text!, active: true }]
    const view = render(header({ ...task, submittedInputs: [{ segments }] }))
    expect(view.container).toHaveTextContent("PNG")
    view.rerender(header({ ...task, text: "plain" }))
    expect(view.container).toHaveTextContent("plain")
    expect(view.container.querySelector("img")).toBeNull()
    expect(read).not.toHaveBeenCalled()
})

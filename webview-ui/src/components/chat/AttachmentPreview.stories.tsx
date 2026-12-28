import type { SemanticInputDocument, SemanticResourceRef } from "@shared/input-semantics/document"
import { ADMITTED_SUBMISSION, submittedInputRow } from "@shared/input-semantics/submitted-input"
import { InputResourceImage, InputResourceOperationResult } from "@shared/proto/dline/file"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { spyOn, userEvent, within } from "storybook/test"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import { sampleImage } from "@/config/storybook/toolCardSamples"
import { FileServiceClient } from "@/services/grpc-client"
import { InputQueuePanel, type InputQueuePanelEntry } from "./input/InputQueuePanel"
import TaskHeader from "./task-header/TaskHeader"
import UserMessage from "./UserMessage"

/*
 * History user cards and the input queue render image attachments as flat chips;
 * hovering an image chip (or a legacy thumbnail) enlarges it in the shared tooltip.
 */

function dataUrlOf(bytes: Uint8Array): string {
    let binary = ""
    for (const byte of bytes) binary += String.fromCharCode(byte)
    return `data:image/png;base64,${btoa(binary)}`
}

const legacyImage = dataUrlOf(sampleImage.data)

const imageRef: SemanticResourceRef = {
    resourceId: "storybook-image",
    expectedContentHash: "a".repeat(64),
    byteLength: sampleImage.data.length,
    mediaType: "image/png",
    generation: 1,
    owner: { kind: "task", taskId: "storybook-task" },
}

function imageDocument(entityId: string, displayName: string, text: string): SemanticInputDocument {
    return {
        schemaVersion: 1,
        parserVersion: "1",
        catalogRevision: "1",
        documentId: `storybook-${entityId}`,
        rawText: `[${displayName}]${text}`,
        nodes: [
            { kind: "image", entityId, resourceId: imageRef.resourceId, displayName },
            { kind: "text", text },
        ],
        resources: [imageRef],
    }
}

const structuredRow = submittedInputRow(
    [{ semanticInput: imageDocument("img-history", "placement.png", " 这里的丝印间距不一致") }],
    ADMITTED_SUBMISSION,
)

const QUEUE_ENTRIES: InputQueuePanelEntry[] = [
    {
        id: "steering-image",
        text: "[placement.png] 这里的丝印间距不一致",
        images: [],
        files: [],
        semanticInput: imageDocument("img-steering", "placement.png", " 这里的丝印间距不一致"),
        mode: "steering",
    },
    {
        id: "legacy-image",
        text: "还有这里的耦合电容",
        images: [legacyImage],
        files: [],
        mode: "queued",
    },
]

const noop = () => undefined

function HistoryCards() {
    return (
        <div className="flex w-[420px] flex-col bg-(--vscode-sideBar-background) py-2 text-(--vscode-foreground)">
            <div className="relative px-4">
                <div className="chat-message chat-user-message relative pt-2.5">
                    <UserMessage
                        inputKind="queued"
                        messageTs={1}
                        queuedInputMode="steering"
                        submittedInputs={structuredRow.submittedInputs}
                        text={structuredRow.text}
                    />
                </div>
            </div>
            <div className="relative px-4">
                <div className="chat-message chat-user-message relative pt-2.5">
                    <UserMessage images={[legacyImage]} messageTs={2} text="这里滤波电容与电源连接，分析错误" />
                </div>
            </div>
            <div className="relative px-4">
                <div className="chat-message chat-user-message relative pt-2.5">
                    <UserMessage images={[legacyImage, legacyImage]} messageTs={3} text="还有这里的耦合电容" />
                </div>
            </div>
        </div>
    )
}

function QueuePanel() {
    const [entries, setEntries] = useState(QUEUE_ENTRIES)
    return (
        <div className="flex h-[460px] w-[420px] flex-col justify-end bg-(--vscode-sideBar-background) text-(--vscode-foreground)">
            <InputQueuePanel
                entries={entries}
                onCancelEdit={noop}
                onEdit={noop}
                onRemove={(id) => setEntries((current) => current.filter((entry) => entry.id !== id))}
                onReorder={noop}
                onToggleMode={noop}
            />
            <div className="chat-composer mb-3 h-20" data-testid="composer-preview" />
        </div>
    )
}

const meta: Meta<typeof HistoryCards> = {
    title: "Chat/Attachment Preview",
    component: HistoryCards,
    parameters: { layout: "padded" },
    decorators: [createStorybookDecorator({ uiLanguage: "zh-CN" }, "max-w-none")],
    beforeEach: () => {
        const read = spyOn(FileServiceClient, "readInputResourceImage").mockResolvedValue(
            InputResourceImage.create({ data: sampleImage.data, mimeType: "image/png" }),
        )
        const openResource = spyOn(FileServiceClient, "openInputResource").mockResolvedValue(
            InputResourceOperationResult.create({}),
        )
        const openImage = spyOn(FileServiceClient, "openImage").mockResolvedValue({})
        return () => {
            read.mockRestore()
            openResource.mockRestore()
            openImage.mockRestore()
        }
    },
}

export default meta
type Story = StoryObj<typeof HistoryCards>

/** Hover the chip / thumbnail to see the enlarged preview. */
export const HistoryCardsStory: Story = { name: "History cards" }

export const TaskTitle: Story = {
    decorators: [createStorybookDecorator({ expandTaskHeader: true }, "max-w-none")],
    render: () => (
        <div className="view-column h-[90vh]" data-testid="chat-column">
            <TaskHeader
                doesModelSupportPromptCache={false}
                onClose={async () => {}}
                task={{
                    ts: 1,
                    type: "say",
                    say: "task",
                    text: structuredRow.text,
                    submittedInputs: structuredRow.submittedInputs,
                }}
                taskId="storybook-task"
                tokensIn={0}
                tokensOut={0}
                totalCost={0}
            />
        </div>
    ),
}

export const InputQueueStory: Story = {
    name: "Input queue",
    render: () => <QueuePanel />,
    play: async ({ canvasElement }) => {
        await userEvent.click(within(canvasElement).getByTestId("input-queue-toggle"))
    },
}

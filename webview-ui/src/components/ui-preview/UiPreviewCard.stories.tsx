import type { UiLanguage } from "@shared/UiLanguage"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { useEffect, useMemo, useRef, useState } from "react"
import { ExtensionStateContext, useExtensionState } from "@/context/ExtensionStateContext"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { TaskServiceClient } from "@/services/grpc-client"
import { uiPreviewDocument } from "../../../../src/hosts/vscode/ui-preview/UiPreviewDocument"
import { previewLabels } from "../../../../src/hosts/vscode/ui-preview/UiPreviewLabels"
import { StorybookThemes } from "../../../.storybook/themes"
import { UiPreviewCard } from "./UiPreviewCard"

const TASK_ID = "ui-preview-story"
const OPENING_ID = "story-opening"
const PREVIEW_ID = "story-prototype"
const INITIAL = "11111111-original"
const LATEST = "22222222-updated"
const TITLE = "Notes prototype"
const ENTRY = "index.html"
const NOTES_SCRIPT = `document.querySelector('#add').addEventListener('click', () => {
    const note = document.querySelector('#note');
    if (!note.value.trim()) return;
    const item = document.createElement('li');
    item.textContent = note.value;
    document.querySelector('#notes').append(item);
    note.value = '';
});`
type Theme = keyof typeof StorybookThemes

function notesFixture(title: string): Map<string, string> {
    return new Map([
        [
            ENTRY,
            `<main><h1>${title}</h1><label>Note <input id="note"></label><button id="add">Add note</button><ul id="notes"></ul></main><script src="notes.js"></script>`,
        ],
        ["notes.js", NOTES_SCRIPT],
    ])
}

function storyDocument(nonce: string) {
    const script = `<script nonce="${nonce}">`
    const bridge = `${script}
        function acquireVsCodeApi() {
            return { postMessage: (data) => parent.postMessage(data, '*') };
        }
        window.addEventListener('message', ({ source, data }) => {
            if (source !== parent || data.kind !== 'theme') return;
            for (const [key, value] of Object.entries(data.values)) document.body.style.setProperty(key, value);
            document.body.classList.toggle('vscode-light', data.light);
            document.body.classList.toggle('vscode-dark', !data.light);
        });
    </script>`
    return uiPreviewDocument(nonce).replace(script, `${bridge}\n${script}`)
}

function sendTheme(frame: HTMLIFrameElement | null, theme: Theme) {
    frame?.contentWindow?.postMessage({ kind: "theme", light: theme === "light", values: StorybookThemes[theme] }, "*")
}

function PreviewStory({
    language,
    cardWidth,
    readOnly,
    theme = "dark",
}: {
    language: UiLanguage
    cardWidth: number
    readOnly: boolean
    theme?: Theme
}) {
    const base = useExtensionState()
    const [visible, setVisible] = useState(false)
    const frame = useRef<HTMLIFrameElement>(null)
    const channel = useMemo(() => crypto.randomUUID(), [])
    const document = useMemo(() => storyDocument(channel), [channel])
    const palette = useRef(theme)
    palette.current = theme
    useEffect(() => sendTheme(frame.current, theme), [theme])
    useEffect(() => {
        const versions = new Map([
            [INITIAL, notesFixture("Notes")],
            [LATEST, notesFixture("My notes")],
        ])
        let draftBase = LATEST
        let draft = notesFixture("My drafts")
        let selected = INITIAL
        let epoch = -1
        const files = (values: Map<string, string>) => Array.from(values, ([path, content]) => ({ path, content }))
        const { requestFailed: _requestFailed, continued: _continued, ...labels } = previewLabels(language)

        function sendDocument() {
            const target = frame.current
            const source = versions.get(selected)
            if (!target || !source) return
            sendTheme(target, palette.current)
            target.contentWindow?.postMessage(
                {
                    kind: "document",
                    channel,
                    epoch: ++epoch,
                    title: TITLE,
                    framework: "html",
                    versionId: selected,
                    versions: [...versions.keys()],
                    files: files(source),
                    writable: !readOnly,
                    draftBaseId: readOnly ? undefined : draftBase,
                    draftFiles: !readOnly && selected === draftBase ? files(draft) : undefined,
                    labels,
                },
                "*",
            )
        }

        function receive({ data, source }: MessageEvent) {
            if (source !== frame.current?.contentWindow || !data) return
            if (data.kind === "ready") {
                sendDocument()
                return
            }
            if (data.epoch !== epoch) return
            switch (data.kind) {
                case "select":
                    if (versions.has(data.versionId)) selected = data.versionId
                    sendDocument()
                    break
                case "draft":
                    if (!readOnly) selected = draftBase
                    sendDocument()
                    break
                case "edit":
                    if (!readOnly && selected === draftBase && draft.has(data.path) && typeof data.content === "string") {
                        draft.set(data.path, data.content)
                    }
                    break
                case "continueVersion":
                    frame.current?.contentWindow?.postMessage(
                        {
                            kind: "status",
                            channel,
                            epoch,
                            text:
                                language === "zh-CN"
                                    ? `引用已选中：${selected}（Storybook 不发送消息）`
                                    : `Selected ${selected} (Storybook does not send messages)`,
                            writable: !readOnly,
                        },
                        "*",
                    )
                    break
                case "publish":
                    if (!readOnly && selected === draftBase) {
                        selected = `${String(versions.size + 1).padStart(8, "0")}-saved`
                        versions.set(selected, new Map(draft))
                        draftBase = selected
                        draft = new Map(draft)
                    }
                    sendDocument()
                    break
            }
        }

        const original = TaskServiceClient.openUiPreview
        const open: typeof original = async (request) => {
            if (request.taskId !== TASK_ID) return original(request)
            if (request.taskInstanceId !== OPENING_ID || request.previewId !== PREVIEW_ID || !versions.has(request.versionId)) {
                throw new Error("Unknown preview revision in Storybook fixture")
            }
            selected = request.versionId
            setVisible(true)
            sendDocument()
            return {}
        }
        window.addEventListener("message", receive)
        TaskServiceClient.openUiPreview = open
        return () => {
            window.removeEventListener("message", receive)
            if (TaskServiceClient.openUiPreview === open) TaskServiceClient.openUiPreview = original
        }
    }, [channel, language, readOnly])

    return (
        <ExtensionStateContext.Provider
            value={{
                ...base,
                taskViewState: {
                    taskId: TASK_ID,
                    taskInstanceId: OPENING_ID,
                    phase: "idle",
                    stateRevision: 1,
                    input: { enabled: false, acceptsText: false, acceptsImages: false, acceptsFiles: false },
                    footer: { actions: [] },
                },
            }}>
            <UiLanguageProvider language={language}>
                <div className="flex w-full min-w-0 flex-col gap-3">
                    <div
                        className="grid w-full grid-cols-[repeat(auto-fit,minmax(min(100%,230px),1fr))] gap-2"
                        style={{ maxWidth: cardWidth }}>
                        <UiPreviewCard preview={{ title: TITLE, previewId: PREVIEW_ID, versionId: INITIAL, framework: "html" }} />
                        <UiPreviewCard preview={{ title: TITLE, previewId: PREVIEW_ID, versionId: LATEST, framework: "html" }} />
                    </div>
                    {visible ? (
                        <iframe
                            className="block h-[min(760px,80vh)] w-full min-w-0 border border-editor-group-border"
                            ref={frame}
                            sandbox="allow-scripts"
                            srcDoc={document}
                            title={language === "zh-CN" ? "UI 预览编辑器" : "UI preview editor"}
                        />
                    ) : null}
                </div>
            </UiLanguageProvider>
        </ExtensionStateContext.Provider>
    )
}

const meta = {
    title: "Chat/UI Preview",
    component: PreviewStory,
    render: (args, { globals }) => <PreviewStory {...args} theme={globals.theme === "vs_light" ? "light" : "dark"} />,
    args: { cardWidth: 960, language: "zh-CN", readOnly: false },
    parameters: { options: { showPanel: false } },
} satisfies Meta<typeof PreviewStory>

export default meta
type Story = StoryObj<typeof meta>

export const Interactive: Story = {}
export const Light: Story = { globals: { theme: "vs_light" } }
export const Dark: Story = { globals: { theme: "vs_dark" } }
export const NarrowReadOnly: Story = { args: { cardWidth: 360, language: "en", readOnly: true } }

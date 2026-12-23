import { inlinePreview, mediaSource, previewBytes } from "@shared/preview"
import type { UiLanguage } from "@shared/UiLanguage"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { useEffect, useMemo, useRef, useState } from "react"
import { ExtensionStateContext, useExtensionState } from "@/context/ExtensionStateContext"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { TaskServiceClient } from "@/services/grpc-client"
import { previewDocument } from "../../../../src/hosts/vscode/preview/PreviewDocument"
import { previewLabels } from "../../../../src/hosts/vscode/preview/PreviewLabels"
import { StorybookThemes } from "../../../.storybook/themes"
import { PreviewCard } from "./PreviewCard"
import { counter, cycle, type PreviewSample, recordSunset, sunset } from "./previewSamples"

const TASK_ID = "preview-story"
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

/** Storybook runs without HostBridge, so only the browser can choose the download destination. */
function downloadFile(path: string, content: string) {
    const bytes = previewBytes({ path, content })
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }))
    const link = document.createElement("a")
    link.href = url
    link.download = path.split("/").at(-1)!
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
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
    return previewDocument(nonce).replace(script, `${bridge}\n${script}`)
}

function sendTheme(frame: HTMLIFrameElement | null, theme: Theme) {
    frame?.contentWindow?.postMessage({ kind: "theme", light: theme === "light", values: StorybookThemes[theme] }, "*")
}

function PreviewStory({
    language,
    cardWidth,
    readOnly,
    theme = "dark",
    sample,
}: {
    sample?: PreviewSample
    language: UiLanguage
    cardWidth: number
    readOnly: boolean
    theme?: Theme
}) {
    const base = useExtensionState()
    const initial = useMemo(
        () =>
            sample ? new Map<string, string>([[sample.path, sample.content], ...(sample.assets ?? [])]) : notesFixture("Notes"),
        [sample],
    )
    const title = sample?.path ?? TITLE
    const preview = { title, previewId: PREVIEW_ID, versionId: INITIAL, framework: "html", mediaFormat: sample?.format } as const
    const [visible, setVisible] = useState(false)
    const frame = useRef<HTMLIFrameElement>(null)
    const channel = useMemo(() => crypto.randomUUID(), [])
    const document = useMemo(() => storyDocument(channel), [channel])
    const palette = useRef(theme)
    palette.current = theme
    useEffect(() => sendTheme(frame.current, theme), [theme])
    useEffect(() => {
        const versions = new Map([[INITIAL, initial]])
        if (!sample) versions.set(LATEST, notesFixture("My notes"))
        let draftBase = sample ? INITIAL : LATEST
        let draft = sample ? new Map(initial) : notesFixture("My drafts")
        let hasDraft = !sample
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
                    title,
                    framework: "html",
                    media: sample?.format && { format: sample.format, src: mediaSource(sample.format, source.get(sample.path)!) },
                    versionId: selected,
                    versions: [...versions.keys()],
                    files: files(source),
                    writable: !readOnly,
                    draftBaseId: !readOnly && hasDraft ? draftBase : undefined,
                    draftFiles: !readOnly && hasDraft && selected === draftBase ? files(draft) : undefined,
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
                        hasDraft = true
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
                case "save": {
                    const current = !readOnly && selected === draftBase ? draft : versions.get(selected)
                    const content = current?.get(data.path)
                    let text = labels.saveFailed
                    if (content !== undefined) {
                        try {
                            downloadFile(data.path, content)
                            text = language === "zh-CN" ? "已请求浏览器下载文件。" : "Browser download requested."
                        } catch {
                            text = labels.saveFailed
                        }
                    }
                    frame.current.contentWindow?.postMessage({ kind: "status", channel, epoch, text, writable: !readOnly }, "*")
                    break
                }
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

        const original = TaskServiceClient.openPreview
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
        TaskServiceClient.openPreview = open
        return () => {
            window.removeEventListener("message", receive)
            if (TaskServiceClient.openPreview === open) TaskServiceClient.openPreview = original
        }
    }, [channel, initial, language, readOnly, sample, title])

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
                        <PreviewCard
                            preview={{
                                ...preview,
                                inline: inlinePreview(
                                    preview,
                                    Array.from(initial, ([path, content]) => ({ path, content })),
                                ),
                            }}
                        />
                        {!sample && <PreviewCard preview={{ ...preview, versionId: LATEST }} />}
                    </div>
                    {visible ? (
                        <div className="fixed inset-0 z-40 flex flex-col bg-background">
                            <button className="self-end px-3 py-1" onClick={() => setVisible(false)} type="button">
                                {language === "zh-CN" ? "关闭编辑器" : "Close editor"}
                            </button>
                            <iframe
                                className="block min-h-0 w-full min-w-0 flex-1 border-0"
                                ref={frame}
                                sandbox="allow-scripts"
                                srcDoc={document}
                                title={language === "zh-CN" ? "预览编辑器" : "Preview editor"}
                            />
                        </div>
                    ) : null}
                </div>
            </UiLanguageProvider>
        </ExtensionStateContext.Provider>
    )
}

const meta = {
    title: "Chat/Preview",
    component: PreviewStory,
    render: (args, { globals, loaded }) => (
        <PreviewStory {...args} sample={loaded.sample} theme={globals.theme === "vs_light" ? "light" : "dark"} />
    ),
    args: { cardWidth: 960, language: "zh-CN", readOnly: false },
    parameters: { options: { showPanel: false } },
} satisfies Meta<typeof PreviewStory>

export default meta
type Story = StoryObj<typeof meta>

export const Svg: Story = { name: "SVG", loaders: [() => ({ sample: cycle })] }
export const Image: Story = { name: "PNG", loaders: [() => ({ sample: sunset })] }
export const Mp4: Story = { name: "MP4", loaders: [async () => ({ sample: await recordSunset() })] }
export const Html: Story = { name: "HTML", loaders: [() => ({ sample: counter })] }
export const Interactive: Story = {}
export const Light: Story = { globals: { theme: "vs_light" } }
export const Dark: Story = { globals: { theme: "vs_dark" } }
export const NarrowReadOnly: Story = { args: { cardWidth: 360, language: "en", readOnly: true } }

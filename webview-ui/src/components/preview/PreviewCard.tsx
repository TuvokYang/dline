import type { InlinePreview, PreviewMessage, PreviewCard as PublishedPreview, VideoResult } from "@shared/preview"
import { interactiveDocument, PREVIEW_BASE_STYLE } from "@shared/preview-bootstrap"
import DOMPurify from "dompurify"
import { ExternalLinkIcon, EyeIcon } from "lucide-react"
import { useLayoutEffect, useMemo, useRef, useState } from "react"
import { PreviewDisclosure } from "@/components/chat/PreviewDisclosure"
import { toolIcon } from "@/components/chat/ToolPresentation"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { TaskServiceClient } from "@/services/grpc-client"
import { MediaPlayer, type PlaybackError } from "./MediaPlayer"
import { useLinkedVideo } from "./useLinkedVideo"

/** Do not upgrade historical passive snapshots to executable content. */
function staticDocument({ html, styles }: Extract<InlinePreview, { kind: "html" }>) {
    const template = document.createElement("template")
    template.innerHTML = html
    const assets = new Map(styles.map(({ path, content }) => [path, content]))
    for (const link of template.content.querySelectorAll('link[rel~="stylesheet"][href]')) {
        const path = link.getAttribute("href")?.replace(/^(?:\.\/|\/)/, "")
        const css = path && assets.get(path)
        if (!css) continue
        const style = document.createElement("style")
        style.textContent = css.replace(/<\/style/gi, "<\\/style")
        link.replaceWith(style)
    }
    const body = DOMPurify.sanitize(template.innerHTML, {
        FORCE_BODY: true,
        USE_PROFILES: { html: true, svg: true },
        FORBID_TAGS: ["script", "iframe", "object", "embed", "meta", "base", "link", "template", "foreignObject"],
        FORBID_ATTR: ["href", "xlink:href", "target", "action", "formaction", "autoplay", "autofocus", "ping"],
    })
    const policy =
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src data:; base-uri 'none'; form-action 'none'"
    return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><style>${PREVIEW_BASE_STYLE}</style>${body}`
}

function VideoNotice({ message }: { message: string }) {
    return (
        <span
            className="inline-flex min-w-0 items-center gap-1.5 align-middle font-normal text-sm text-description"
            data-testid="preview-video-notice"
            role="status">
            <svg
                aria-hidden="true"
                className="size-4 shrink-0 text-error"
                fill="none"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="1.8"
                viewBox="0 0 24 24">
                <path d="M10 5H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h2m4 0h4a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-1" />
                <path d="m12 3-5 9h5l-5 9M16 10l6-3v10l-6-3" />
            </svg>
            <span className="ph-no-capture min-w-0 wrap-anywhere">{message}</span>
        </span>
    )
}

interface PreviewProps {
    preview: PreviewMessage
    expansion?: { expanded: boolean; onToggle: () => void }
}

export function PreviewCard(props: PreviewProps) {
    const { preview } = props
    if ("previewId" in preview && preview.inline?.kind === "linked_video") {
        return <LinkedCard {...props} preview={preview} />
    }
    return <PreviewContent {...props} key={"previewId" in preview ? preview.versionId : preview.path} />
}

function LinkedCard(props: PreviewProps & { preview: PublishedPreview }) {
    const { taskViewState } = useExtensionState()
    const taskId = taskViewState?.taskId ?? ""
    const taskInstanceId = taskViewState?.taskInstanceId ?? ""
    return (
        <VideoOpening
            {...props}
            key={`${taskId}:${taskInstanceId}:${props.preview.previewId}:${props.preview.versionId}`}
            taskId={taskId}
            taskInstanceId={taskInstanceId}
        />
    )
}

function VideoOpening({
    taskId,
    taskInstanceId,
    preview,
    expansion,
}: PreviewProps & { preview: PublishedPreview; taskId: string; taskInstanceId: string }) {
    const linked = useLinkedVideo(taskId, taskInstanceId, preview.previewId, preview.versionId)
    return <PreviewContent expansion={expansion} linked={linked} preview={preview} />
}

function PreviewContent({ preview, expansion, linked }: PreviewProps & { linked?: VideoResult }) {
    const { t } = useUiTranslation()
    const [open, setOpen] = useState(true)
    const [toolbar, setToolbar] = useState<HTMLSpanElement | null>(null)
    const [wide, setWide] = useState(false)
    const [ratio, setRatio] = useState<number>()
    const card = useRef<HTMLElement>(null)
    const disclosure = expansion ?? { expanded: open, onToggle: () => setOpen(!open) }
    const published = "previewId" in preview ? preview : undefined
    const inline = published?.inline
    const path = "videoError" in preview ? preview.path : inline?.kind === "linked_video" ? inline.path : preview.sourcePath
    const [playbackError, setPlaybackError] = useState<PlaybackError>()
    const issue = "videoError" in preview ? preview.videoError : linked && "error" in linked ? linked.error : playbackError
    const pathIssue = issue === "path_missing" || issue === "path_denied" || issue === "file_too_large"
    const message = pathIssue ? t(`shell.media.${issue}`, { path: path ?? "" }) : issue && t(`shell.media.${issue}`)
    const notice = message && <VideoNotice message={message} />
    const format = published ? (published.mediaFormat ?? published.framework) : path?.split(".").at(-1)
    const title = published?.title
    const missing = issue === "path_missing"
    const showTitle = title && title !== path && !(missing && title === path?.split(/[\\/]/).at(-1))
    const showPath = path && !missing && (disclosure.expanded || !pathIssue)
    const [frameNonce] = useState(() => crypto.randomUUID())
    const interactive = inline?.kind === "html" && Array.isArray(inline.scripts)
    const html = useMemo(() => {
        if (inline?.kind !== "html") return undefined
        return interactive ? interactiveDocument(inline, frameNonce) : staticDocument(inline)
    }, [inline, interactive, frameNonce])
    const playable = inline?.kind === "media" || inline?.kind === "linked_video"
    const media = inline?.kind === "media" && typeof inline.src === "string" ? inline : undefined
    const source = media?.src ?? (linked && "url" in linked ? linked : undefined)
    const canDisplay = playbackError !== "unsupported" && playbackError !== "decode"
    useLayoutEffect(() => {
        const element = card.current
        if (!element || !playable) return
        const observer = new ResizeObserver(([entry]) => setWide(entry.contentRect.width >= 420))
        observer.observe(element)
        return () => observer.disconnect()
    }, [playable])
    const controls = {
        toolbar: wide && disclosure.expanded ? toolbar : null,
        expanded: disclosure.expanded,
        onError: setPlaybackError,
        onRatio: setRatio,
    }
    return (
        <section
            className="preview-card flex max-h-[60vh] min-h-0 min-w-0 flex-col overflow-hidden"
            data-testid="preview-card"
            ref={card}
            style={{ maxWidth: ratio && !issue ? `max(6rem, calc(var(--preview-height) * ${ratio}))` : undefined }}>
            <PreviewDisclosure
                actions={
                    published && (
                        <>
                            {playable && disclosure.expanded && <span className="shrink-0 empty:hidden" ref={setToolbar} />}
                            {inline?.kind !== "linked_video" && <EditorAction preview={published} />}
                        </>
                    )
                }
                bodyClassName="min-h-0 overflow-hidden overscroll-x-contain"
                expansion={inline || !published ? disclosure : undefined}
                headerTestId="preview-header"
                icon={<EyeIcon aria-hidden="true" className={toolIcon} />}
                title={
                    <span className="flex h-7 min-w-0 items-center gap-2 overflow-hidden text-sm leading-none whitespace-nowrap">
                        <span className="shrink-0">{t("chatRows.preview.open")}</span>
                        <span className="shrink-0 text-description">{format?.toUpperCase()}</span>
                        {showTitle && (
                            <span className="ph-no-capture truncate" title={title}>
                                {title}
                            </span>
                        )}
                        {showPath && (
                            <bdi className="ph-no-capture truncate font-normal text-description" title={path}>
                                {path}
                            </bdi>
                        )}
                        {!disclosure.expanded && notice}
                    </span>
                }>
                {published && source && canDisplay ? (
                    <MediaPlayer
                        {...controls}
                        frames={media?.frames}
                        poster={media?.poster}
                        src={source}
                        title={published.title}
                    />
                ) : html ? (
                    <iframe
                        className="block h-(--preview-height) w-full border-0 bg-white"
                        referrerPolicy="no-referrer"
                        sandbox={interactive ? "allow-scripts" : ""}
                        srcDoc={html}
                        title={published?.title}
                    />
                ) : null}
                {disclosure.expanded && notice}
            </PreviewDisclosure>
        </section>
    )
}

function EditorAction({ preview }: { preview: PublishedPreview }) {
    const { taskViewState } = useExtensionState()
    const { t } = useUiTranslation()
    const [opening, setOpening] = useState(false)
    const [failed, setFailed] = useState(false)

    async function openEditor() {
        if (!taskViewState?.taskInstanceId || opening) return
        setOpening(true)
        setFailed(false)
        try {
            await TaskServiceClient.openPreview({
                taskId: taskViewState.taskId,
                taskInstanceId: taskViewState.taskInstanceId,
                previewId: preview.previewId,
                versionId: preview.versionId,
            })
        } catch {
            setFailed(true)
        } finally {
            setOpening(false)
        }
    }

    return (
        <>
            <Tooltip>
                <TooltipTrigger asChild>
                    <button
                        aria-label={t("chatRows.preview.openEditor")}
                        className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-sm border-0 bg-transparent p-0 text-description hover:bg-toolbar-hover hover:text-foreground focus-visible:-outline-offset-1 disabled:cursor-default disabled:opacity-50"
                        disabled={opening || !taskViewState?.taskInstanceId}
                        onClick={() => void openEditor()}
                        type="button">
                        <ExternalLinkIcon aria-hidden="true" className="size-4" />
                    </button>
                </TooltipTrigger>
                <TooltipContent>{t("chatRows.preview.openEditor")}</TooltipContent>
            </Tooltip>
            {failed && <span role="alert">{t("chatRows.preview.openFailed")}</span>}
        </>
    )
}

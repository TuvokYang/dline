import { inlineMedia, type PreviewFrames, type VideoResult } from "@shared/preview"
import { PREVIEW_BASE_STYLE } from "@shared/preview-bootstrap"
import DOMPurify from "dompurify"
import { PauseIcon, PlayIcon, RotateCcwIcon, SquareIcon, Volume2Icon, VolumeXIcon } from "lucide-react"
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { InlineMedia } from "@/components/common/InlineMedia"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"

export type PlaybackError = "decode" | "failed" | "unsupported"

interface PlayerProps {
    src: string | Extract<VideoResult, { url: string }>
    onError: (error?: PlaybackError) => void
    onRatio: (ratio: number) => void
    title: string
    poster?: string
    frames?: PreviewFrames
    toolbar: HTMLSpanElement | null
    expanded: boolean
}

const reveal =
    "pointer-events-none opacity-0 motion-safe:transition-opacity group-hover/player:pointer-events-auto group-hover/player:opacity-100 group-has-[:focus-visible]/player:pointer-events-auto group-has-[:focus-visible]/player:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100"

function PlayerButton({
    label,
    onClick,
    children,
    center,
}: {
    label: string
    onClick: () => void
    children: ReactNode
    center?: boolean
}) {
    return (
        <Tooltip delayDuration={250}>
            <TooltipTrigger asChild>
                <button
                    aria-label={label}
                    className={cn(
                        "grid cursor-pointer place-items-center border-0 bg-transparent p-0 text-white drop-shadow-[0_1px_2px_#111]",
                        center ? "absolute inset-0 w-full" : "size-7 rounded-sm hover:text-white/80",
                    )}
                    data-testid={center ? "preview-play" : undefined}
                    onClick={onClick}
                    type="button">
                    {children}
                </button>
            </TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
        </Tooltip>
    )
}

function clock(time: number) {
    return `${Math.floor(time / 60)}:${String(Math.floor(time % 60)).padStart(2, "0")}`
}

/** Only declarative animations get a controllable document. Static SVG stays in image mode. */
function animatedSvg(src: string) {
    let svg: string
    try {
        svg = src.includes(";base64,")
            ? new TextDecoder().decode(Uint8Array.from(atob(src.split(",")[1]), (c) => c.charCodeAt(0)))
            : decodeURIComponent(src.slice(src.indexOf(",") + 1))
    } catch {
        return undefined
    }
    if (!/<animate(?:Transform|Motion)?\b|@keyframes\b/i.test(svg)) return undefined
    const fragment = DOMPurify.sanitize(svg, {
        USE_PROFILES: { svg: true, svgFilters: true },
        ADD_TAGS: ["animate", "animateTransform", "animateMotion", "style", "use"],
        ADD_ATTR: ["attributeName", "repeatCount", "dur", "values", "from", "to", "begin", "path", "additive"],
        FORBID_TAGS: ["script", "foreignObject", "a", "set", "image"],
        RETURN_DOM_FRAGMENT: true,
    })
    const root = fragment.querySelector("svg")
    if (!root) return undefined
    // Permit only local definitions. SMIL must not retarget references after sanitization.
    for (const node of root.querySelectorAll("*")) {
        if (/href$/i.test(node.getAttribute("attributeName")?.trim() ?? "")) node.remove()
        for (const name of ["href", "xlink:href"]) {
            const value = node.getAttribute(name)
            if (value !== null && !/^#[\w.:-]+$/.test(value)) node.removeAttribute(name)
        }
    }
    const box = root
        .getAttribute("viewBox")
        ?.trim()
        .split(/[\s,]+/)
        .map(Number)
    const width = box?.[2] ?? Number.parseFloat(root.getAttribute("width") ?? "")
    const height = box?.[3] ?? Number.parseFloat(root.getAttribute("height") ?? "")
    const ratio = width > 0 && height > 0 && Number.isFinite(width / height) ? width / height : 2
    if (!box && width > 0 && height > 0) root.setAttribute("viewBox", `0 0 ${width} ${height}`)
    const policy = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"
    const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><style>${PREVIEW_BASE_STYLE}body>svg{display:block;width:100vw;height:100vh}</style>${root.outerHTML}`
    return { html, ratio }
}

function blobSource(src: string) {
    const [header, payload] = src.split(",")
    const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0))
    return URL.createObjectURL(new Blob([bytes], { type: header.slice(5, -7) }))
}

function useVideoSource(src: PlayerProps["src"], enabled: boolean) {
    const video = useRef<HTMLVideoElement>(null)
    useEffect(() => {
        const player = video.current
        if (!enabled || !player) return
        const resource = typeof src === "string" ? blobSource(src) : src.url
        player.src = resource
        return () => {
            // A virtualized row can unmount before the browser starts fetching metadata.
            player.removeAttribute("src")
            player.load()
            if (typeof src === "string") URL.revokeObjectURL(resource)
        }
    }, [enabled, src])
    return video
}

export function MediaPlayer({ src, title, poster, frames, toolbar, expanded, onError, onRatio }: PlayerProps) {
    const { t } = useUiTranslation()
    const frame = useRef<HTMLIFrameElement>(null)
    const [playing, setPlaying] = useState(false)
    const [muted, setMuted] = useState(false)
    const [duration, setDuration] = useState(0)
    const [time, setTime] = useState(0)
    const format = typeof src === "string" ? inlineMedia(src) : src.format
    const animation = useMemo(() => (format === "svg" && typeof src === "string" ? animatedSvg(src) : undefined), [format, src])
    useLayoutEffect(() => {
        if (animation) onRatio(animation.ratio)
    }, [animation, onRatio])
    const [fallback, setFallback] = useState(false)
    const video = useVideoSource(src, !fallback && (format === "mp4" || format === "webm"))
    const position = useRef(0)
    const seek = (value: number) => {
        const next = Math.min(duration, Math.max(value, 0))
        if (video.current) video.current.currentTime = next
        position.current = next
        setTime(next)
    }
    useEffect(() => {
        if (!fallback || !playing) return
        let last = performance.now()
        let timer: number
        const tick = (now: number) => {
            position.current = Math.min(duration, position.current + (now - last) / 1000)
            last = now
            setTime(position.current)
            if (position.current >= duration) setPlaying(false)
            else timer = requestAnimationFrame(tick)
        }
        timer = requestAnimationFrame(tick)
        return () => cancelAnimationFrame(timer)
    }, [duration, fallback, playing])

    function loadFailed(code?: number) {
        setPlaying(false)
        if (
            frames?.images.length &&
            frames.interval > 0 &&
            frames.images.every((image) => image.startsWith("data:image/webp;base64,"))
        ) {
            setFallback(true)
            setDuration(frames.interval * frames.images.length)
            onError()
            return
        }
        onError(code === 3 ? "decode" : code === 4 ? "unsupported" : "failed")
    }

    const updateSvg = useCallback((play: boolean, rewind: boolean) => {
        const doc = frame.current?.contentDocument
        const svg = doc?.querySelector("svg")
        if (!svg || !doc) return
        if (rewind) svg.setCurrentTime(0)
        if (play) svg.unpauseAnimations()
        else svg.pauseAnimations()
        for (const effect of doc.getAnimations()) {
            if (rewind) effect.currentTime = 0
            if (play) effect.play()
            else effect.pause()
        }
        setPlaying(play)
    }, [])

    useEffect(() => {
        if (expanded) return
        video.current?.pause()
        updateSvg(false, false)
        setPlaying(false)
    }, [expanded, video, updateSvg])

    if (typeof src === "string" && !animation && format !== "mp4" && format !== "webm") {
        return <InlineMedia alt={title} onRatio={onRatio} src={src} />
    }

    function playback(play: boolean, rewind = false) {
        if (animation) return updateSvg(play, rewind)
        if (fallback) {
            if (rewind || (play && time >= duration)) seek(0)
            setPlaying(play)
            return
        }
        const player = video.current
        if (!player) return
        if (rewind) player.currentTime = 0
        if (!play) return player.pause()
        onError()
        void player.play().catch((cause) => {
            if (cause.name === "NotSupportedError") loadFailed(4)
            else if (cause.name !== "AbortError") onError("failed")
        })
    }

    const PlayState = playing ? PauseIcon : PlayIcon
    const Sound = muted ? VolumeXIcon : Volume2Icon
    const actions = (
        <div
            className={cn(
                "flex gap-1",
                toolbar
                    ? "[&_button]:size-6 [&_button]:text-foreground [&_button]:drop-shadow-none hover:[&_button]:bg-toolbar-hover"
                    : cn("absolute top-1.5 right-1.5", reveal),
            )}
            data-testid="preview-playback-actions">
            <PlayerButton label={t("shell.media.stop")} onClick={() => playback(false, true)}>
                <SquareIcon aria-hidden="true" className="size-3" fill="currentColor" />
            </PlayerButton>
            <PlayerButton label={t("shell.media.restart")} onClick={() => playback(true, true)}>
                <RotateCcwIcon aria-hidden="true" className="size-4" />
            </PlayerButton>
        </div>
    )
    return (
        <div className="group/player relative min-w-0" data-testid="preview-player">
            {animation ? (
                <iframe
                    className="preview-media border-0"
                    onLoad={() => updateSvg(false, true)}
                    ref={frame}
                    referrerPolicy="no-referrer"
                    sandbox="allow-same-origin"
                    srcDoc={animation.html}
                    style={{ aspectRatio: animation.ratio }}
                    title={title}
                />
            ) : fallback && frames ? (
                <img
                    alt={title}
                    className="preview-media"
                    data-testid="preview-keyframe"
                    onError={() => onError("decode")}
                    onLoad={({ currentTarget }) => onRatio(currentTarget.naturalWidth / currentTarget.naturalHeight)}
                    src={frames.images[Math.min(frames.images.length - 1, Math.floor(time / frames.interval))]}
                />
            ) : (
                <video
                    aria-label={title}
                    className="preview-media"
                    muted={muted}
                    onDurationChange={({ currentTarget }) => {
                        if (Number.isFinite(currentTarget.duration)) setDuration(currentTarget.duration)
                    }}
                    onEnded={() => setPlaying(false)}
                    onError={({ currentTarget }) => loadFailed(currentTarget.error?.code)}
                    onLoadedMetadata={({ currentTarget }) => {
                        if (currentTarget.videoHeight) onRatio(currentTarget.videoWidth / currentTarget.videoHeight)
                    }}
                    onPause={() => setPlaying(false)}
                    onPlay={() => setPlaying(true)}
                    onTimeUpdate={({ currentTarget }) => setTime(currentTarget.currentTime)}
                    playsInline
                    poster={poster && inlineMedia(poster) === "png" ? poster : undefined}
                    preload="metadata"
                    ref={video}
                />
            )}
            <PlayerButton center label={t(playing ? "shell.media.pause" : "shell.media.play")} onClick={() => playback(!playing)}>
                <PlayState
                    aria-hidden="true"
                    className={cn("size-12 opacity-70 motion-safe:transition-opacity", playing && reveal)}
                    fill="currentColor"
                />
            </PlayerButton>
            {toolbar ? createPortal(actions, toolbar) : actions}
            {!animation && (
                <div className={cn("absolute inset-x-0 bottom-0 flex items-center gap-2 px-2 py-1 text-white", reveal)}>
                    <PlayerButton label={t(muted ? "shell.media.unmute" : "shell.media.mute")} onClick={() => setMuted(!muted)}>
                        <Sound aria-hidden="true" className="size-4" />
                    </PlayerButton>
                    <input
                        aria-label={t("shell.media.seek")}
                        className="min-w-0 flex-1 cursor-pointer accent-white"
                        disabled={!duration}
                        max={duration}
                        min={0}
                        onChange={(event) => seek(event.currentTarget.valueAsNumber)}
                        step="any"
                        type="range"
                        value={time}
                    />
                    <span className="text-xs tabular-nums">{`${clock(time)} / ${clock(duration)}`}</span>
                </div>
            )}
        </div>
    )
}

import { inlineMedia } from "@shared/preview"
import { useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"

interface InlineMediaProps {
    src: string
    alt?: string
    title?: string
    poster?: string
    onRatio?: (ratio: number) => void
}

/** Render passive media only. Raw SVG never becomes a subtree of the Webview. */
export function InlineMedia({ src, alt, title, poster, onRatio }: InlineMediaProps) {
    const { t } = useUiTranslation()
    const [failed, setFailed] = useState<{ src: string; code?: number }>()
    const format = inlineMedia(src)
    if (!format || failed?.src === src) {
        const code = failed?.src === src ? failed.code : undefined
        const message = code === 3 ? "shell.media.decode" : code === 4 ? "shell.media.unsupported" : "shell.media.failed"
        return (
            <span className="text-description" role="status">
                {t(message)} {alt}
            </span>
        )
    }
    const props = { className: "block max-h-[60vh] max-w-full object-contain", src, title }
    return format === "webm" || format === "mp4" ? (
        <video
            {...props}
            aria-label={alt || t("shell.media.video")}
            controls
            onError={(event) => setFailed({ src, code: event.currentTarget.error?.code })}
            playsInline
            poster={poster && inlineMedia(poster) === "png" ? poster : undefined}
            preload="metadata"
        />
    ) : (
        <img
            {...props}
            alt={alt ?? ""}
            className={onRatio ? "preview-media" : props.className}
            onError={() => setFailed({ src })}
            onLoad={({ currentTarget }) => {
                if (currentTarget.naturalHeight) onRatio?.(currentTarget.naturalWidth / currentTarget.naturalHeight)
            }}
        />
    )
}

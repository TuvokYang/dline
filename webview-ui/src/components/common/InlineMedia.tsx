import { inlineMedia } from "@shared/ui-preview"
import { useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"

interface InlineMediaProps {
    src: string
    alt?: string
    title?: string
}

/** Render passive media only. Raw SVG never becomes a subtree of the Webview. */
export function InlineMedia({ src, alt, title }: InlineMediaProps) {
    const { t } = useUiTranslation()
    const [failed, setFailed] = useState<string>()
    const format = inlineMedia(src)
    if (!format || failed === src) {
        return (
            <span className="text-description" role="status">
                {t("shell.media.failed")} {alt}
            </span>
        )
    }
    const props = { className: "block max-h-[60vh] max-w-full object-contain", src, title, onError: () => setFailed(src) }
    return format === "webm" || format === "mp4" ? (
        <video {...props} aria-label={alt || t("shell.media.video")} controls playsInline preload="metadata" />
    ) : (
        <img {...props} alt={alt ?? ""} />
    )
}

import { DLINE_MARK_PATH, DLINE_MARK_VIEW_BOX } from "@shared/brand/dlineMarkPaths"
import { Folder } from "lucide-react"

/** Keep the notification badge independent of the shell's monochrome activity icon. */
export function NotificationBrand({ workspace, remote }: { workspace: string; remote?: string }) {
    return (
        <span className="inline-flex min-w-0 items-center gap-1.5 text-[12px] leading-[20px]">
            <svg aria-hidden="true" className="shrink-0" height="20" viewBox={DLINE_MARK_VIEW_BOX} width="20">
                <rect fill="#2266ce" height="32" rx="8" width="32" />
                <path d={DLINE_MARK_PATH} fill="white" transform="translate(4 4) scale(.75)" />
            </svg>
            <strong className="shrink-0 font-semibold">Dline</strong>
            <span aria-hidden="true">·</span>
            <Folder aria-hidden className="shrink-0" size={14} />
            <span className="ph-no-capture min-w-0 truncate">{workspace}</span>
            {remote && <span className="ph-no-capture min-w-0 truncate">{remote}</span>}
        </span>
    )
}

import { memo } from "react"
import MarkdownBlock from "../common/MarkdownBlock"
import { ProgressContent } from "./ProgressContent"

export const MarkdownRow = memo(({ markdown, showCursor }: { markdown?: string; showCursor?: boolean }) => {
    return (
        <div className="wrap-anywhere overflow-hidden [&_p]:mb-0">
            <ProgressContent content={markdown ?? ""}>
                {(prose, isLast) => <MarkdownBlock markdown={prose} showCursor={isLast && showCursor} />}
            </ProgressContent>
        </div>
    )
})

MarkdownRow.displayName = "MarkdownRow"

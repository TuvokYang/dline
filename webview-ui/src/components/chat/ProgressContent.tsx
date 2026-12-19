import { parseFocusChainItem } from "@shared/focus-chain-utils"
import { Fragment, type ReactNode } from "react"
import ChecklistRenderer from "../common/ChecklistRenderer"

interface ProgressProps {
    content: string
    children: (prose: string, isLast: boolean) => ReactNode
}

/** Only complete, standalone protocol blocks become snapshots. Markdown examples stay intact. */
export function ProgressContent({ content, children }: ProgressProps) {
    if (!content.includes("</task_progress>")) return children(content, true)
    const parts: ReactNode[] = []
    let fence = ""
    let offset = 0
    let start = -1
    let body = 0
    for (const line of content.matchAll(/^ {0,3}(`{3,}[^\n]*|~{3,}[^\n]*|<\/?task_progress>[ \t]*\r?)$/gm)) {
        const token = line[1].trim()
        if (fence) {
            if (token.length >= fence.length && token === fence[0].repeat(token.length)) fence = ""
            continue
        }
        if (token[0] !== "<") {
            fence = /^(`+|~+)/.exec(token)?.[0] ?? ""
            continue
        }
        if (token === "<task_progress>") {
            start = line.index
            body = start + line[0].length
            continue
        }
        if (start < 0) continue
        const text = content.slice(body, line.index).trim()
        const lines = text.split(/\r?\n/)
        const items = lines.map((entry) => parseFocusChainItem(entry.trim())).filter((item) => item !== null)
        if (items.length === 0) {
            start = -1
            continue
        }
        const title = /^#\s+(.+)$/.exec(lines[0])?.[1]
        const before = content.slice(offset, start)
        if (before.trim()) parts.push(<Fragment key={`text-${offset}`}>{children(before, false)}</Fragment>)
        parts.push(
            <section
                className="ph-no-capture my-2 min-w-0 rounded-sm border border-description/25 bg-foreground/5 px-2 py-1.5 text-foreground wrap-anywhere"
                data-testid="compaction-task-progress"
                key={`progress-${start}`}>
                <div className="mb-1 flex items-baseline gap-2 text-xs font-semibold">
                    {title && <span className="min-w-0">{title}</span>}
                    <span className="ml-auto shrink-0 font-mono text-description">
                        {items.filter((item) => item.checked).length}/{items.length}
                    </span>
                </div>
                <ChecklistRenderer text={title ? lines.slice(1).join("\n") : text} />
            </section>,
        )
        offset = line.index + line[0].length
        start = -1
    }
    if (!parts.length) return children(content, true)
    const tail = content.slice(offset)
    if (tail.trim()) parts.push(<Fragment key={`text-${offset}`}>{children(tail, true)}</Fragment>)
    return <>{parts}</>
}

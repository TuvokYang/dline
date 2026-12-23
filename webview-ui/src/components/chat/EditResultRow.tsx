import { StringRequest } from "@shared/proto/dline/common"
import { ReplaceAllIcon, TextCursorInputIcon } from "lucide-react"
import { memo } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { FileServiceClient } from "@/services/grpc-client"
import { DiffLine } from "./DiffEditRow"
import { PreviewDisclosure } from "./PreviewDisclosure"
import { fileToolIcon } from "./ToolPresentation"

export interface MatchEntry {
    file: string
    line: number
    column: number
    originalText: string
    newText: string
    diff: string
}

interface EditResultRowProps {
    content: string
    isExpanded: boolean
    onToggleExpand: () => void
    toolType: "renameSymbol" | "replaceText"
    path?: string
    query?: string
    files?: number
    count?: number
    dryRun?: boolean
    matches?: MatchEntry[]
}

const OLD_BG_CLASS = "bg-red-500/20"
const NEW_BG_CLASS = "bg-green-500/20"

export const EditResultRow = memo<EditResultRowProps>((props) => {
    const { content, path, query, files, count, dryRun, toolType, matches, isExpanded, onToggleExpand } = props
    const { t } = useUiTranslation()
    const rename = toolType === "renameSymbol"
    const Icon = rename ? TextCursorInputIcon : ReplaceAllIcon
    const label = t(rename ? "chatRows.edit.rename" : "chatRows.edit.replace")
    const lines = content.split(/\r?\n/)
    const error = lines[0]?.startsWith("Error:") ? lines.shift() : undefined
    const header = lines.shift() ?? ""
    const parsed = header.match(
        /^(?:Rename|Replace):\s*(.*?)\s*->\s*(.*?)\s+\((\d+) files?, (\d+) changes?\)(?:\s*\((preview)\))?$/,
    )
    const first = matches?.[0]
    const previous = first?.originalText ?? parsed?.[1]
    const next = first?.newText ?? parsed?.[2]
    const fileCount = files ?? (parsed ? Number(parsed[3]) : matches && new Set(matches.map((match) => match.file)).size)
    const changes = count ?? (parsed ? Number(parsed[4]) : matches?.length)
    const stats = fileCount !== undefined && changes !== undefined ? t("chatRows.edit.counts", { files: fileCount, changes }) : ""
    const preview = dryRun ?? !!parsed?.[5]
    const title = (
        <span
            className={cn(
                "flex min-w-0 items-center gap-x-1.5 gap-y-0.5 py-1 text-sm",
                isExpanded ? "flex-wrap" : "overflow-hidden whitespace-nowrap",
            )}
            data-edit-kind={toolType}>
            <span className="shrink-0 font-medium">{label}</span>
            {previous !== undefined && next !== undefined ? (
                renderHeader(previous, next, isExpanded)
            ) : (
                <span className={isExpanded ? "min-w-0 wrap-anywhere" : "truncate"}>
                    {header || query || (error ? "" : t("chatRows.edit.processing"))}
                </span>
            )}
            {stats && <span className="shrink-0 text-xs text-foreground tabular-nums">{stats}</span>}
            {preview && (
                <span className="shrink-0 rounded-full bg-current/15 px-1.5 text-xs font-medium text-[color:var(--tool-wait)]">
                    {t("chatRows.edit.preview")}
                </span>
            )}
            {path && (
                <span className={cn("text-xs text-description", isExpanded ? "basis-full wrap-anywhere" : "truncate")}>
                    {path}
                </span>
            )}
        </span>
    )
    const hasOutput = lines.some((line) => line.trim())
    const hasDetails = !!matches?.length || hasOutput
    return (
        <>
            <PreviewDisclosure
                bodyClassName="card-scroll-inset min-h-0 overflow-y-auto overscroll-x-contain text-sm"
                expansion={hasDetails ? { expanded: isExpanded, onToggle: onToggleExpand } : undefined}
                icon={<Icon aria-hidden="true" className={fileToolIcon} />}
                title={title}>
                {hasDetails && isExpanded && (
                    <>
                        {matches?.length ? renderMatches(matches) : renderBody(lines)}
                        {!!matches?.length && hasOutput && (
                            <details className="px-2 py-1 text-description">
                                <summary className="cursor-pointer">{t("chatRows.edit.output")}</summary>
                                {renderBody([header, ...lines])}
                            </details>
                        )}
                    </>
                )}
            </PreviewDisclosure>
            {error && <div className="mt-1 px-2.5 text-xs font-bold text-error wrap-anywhere">{error}</div>}
        </>
    )
})

function renderHeader(oldText: string, newText: string, expanded: boolean): React.ReactNode {
    const token = cn("rounded-sm px-0.5", !expanded && "truncate")
    return (
        <span className={cn("ph-no-capture min-w-0", expanded ? "whitespace-pre-wrap wrap-anywhere" : "flex items-center")}>
            <span className={cn(token, OLD_BG_CLASS)}>{oldText || '""'}</span>
            <span className="mx-1 shrink-0">→</span>
            <span className={cn(token, "font-semibold", NEW_BG_CLASS)}>{newText || '""'}</span>
        </span>
    )
}

function renderBody(lines: string[]): React.ReactNode {
    const els: React.ReactNode[] = []
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        // Path line: "path L:col"
        const pm = line.match(/^(.+)\s+L(\d+):(\d+)$/)
        if (pm) {
            els.push(
                <button
                    className="flex items-center w-full text-left py-0.5 cursor-pointer whitespace-nowrap text-description font-medium hover:underline"
                    key={`p-${i}`}
                    onClick={() =>
                        FileServiceClient.openFileRelativePath(StringRequest.create({ value: `${pm[1]}:${pm[2]}` })).catch(
                            console.error,
                        )
                    }
                    type="button">
                    {pm[1]} L{pm[2]}:{pm[3]}
                </button>,
            )
            continue
        }
        const isOld = line.startsWith("- ")
        const isNew = line.startsWith("+ ")
        const bgClass = isOld ? OLD_BG_CLASS : isNew ? NEW_BG_CLASS : ""
        els.push(
            <div className={cn("whitespace-pre-wrap break-all py-0.5 px-1 rounded-sm text-sm", bgClass)} key={`l-${i}`}>
                {line}
            </div>,
        )
    }
    return <div className="space-y-0.5">{els}</div>
}

/** Render diff lines with inline fragment highlighting. */
function renderMatches(matches: MatchEntry[]): React.ReactNode {
    return (
        <div className="space-y-1">
            {matches.map((m, i) => (
                <div className="mb-1" key={i}>
                    <button
                        className="block cursor-pointer border-0 bg-transparent px-2 py-1 text-left text-xs text-description wrap-anywhere hover:underline"
                        onClick={() =>
                            FileServiceClient.openFileRelativePath(StringRequest.create({ value: `${m.file}:${m.line}` })).catch(
                                console.error,
                            )
                        }
                        type="button">
                        {m.file} L{m.line}:{m.column}
                    </button>
                    {renderDiffLines(m)}
                </div>
            ))}
        </div>
    )
}

/**
 * Render diff lines from a match.
 * - line: shallow red bg, originalText fragment gets line-through + deep red text
 * + line: shallow green bg, newText fragment gets bold + deep green text
 */
function renderDiffLines(m: MatchEntry): React.ReactNode {
    return (
        <div className="min-w-full w-max">
            {m.diff.split(/\r?\n/).map((line, index) => (
                <DiffLine
                    key={index}
                    line={line}
                    renderCode={(code, deletion) => renderInlineHighlight(code, deletion ? m.originalText : m.newText, deletion)}
                    showLineNumberColumn={false}
                />
            ))}
        </div>
    )
}

/**
 * Split text around highlight fragment.
 * Old: strikethrough + deep red. New: bold + deep green.
 */
function renderInlineHighlight(text: string, fragment: string, isOld: boolean): React.ReactNode {
    if (!fragment) return text
    const idx = text.indexOf(fragment)
    if (idx === -1) return text
    const before = text.substring(0, idx)
    const after = text.substring(idx + fragment.length)
    return (
        <>
            {before}
            <span className={isOld ? "line-through text-error font-medium" : "font-bold text-success"}>{fragment}</span>
            {after}
        </>
    )
}

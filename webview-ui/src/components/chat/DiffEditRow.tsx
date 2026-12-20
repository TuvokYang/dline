import { StringRequest } from "@shared/proto/dline/common"
import { ChevronRightIcon, FilePlus, FileText, FileX } from "lucide-react"
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { TargetTooltip } from "@/components/common/TargetLink"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { FileServiceClient } from "@/services/grpc-client"
import { fileToolIcon } from "./ToolPresentation"

interface Patch {
    action: string
    path: string
    lines: string[]
    additions: number
    deletions: number
}

const MARKERS = {
    NEW_BEGIN: "*** Begin Patch",
    NEW_END: "*** End Patch",
    FILE_PATTERN: /^\*\*\* (Add|Update|Delete) File: (.+)$/m,
} as const

const ACTION_STYLES = {
    Add: { icon: FilePlus, iconClass: "text-success" },
    Delete: { icon: FileX, iconClass: "text-error" },
    default: { icon: FileText, iconClass: "text-description" },
} as const

interface DiffEditRowProps {
    patch: string | string[]
    path: string
    isLoading?: boolean
    startLineNumbers?: number[]
    /** Per-block error messages, same index as startLineNumbers */
    blockErrors?: (string | undefined)[]
    /** Action type for icon: "Add" → FilePlus, "Update" → FileText */
    fileAction?: "Add" | "Update"
}

export const DiffEditRow = memo<DiffEditRowProps>(({ patch, path, isLoading, startLineNumbers, blockErrors, fileAction }) => {
    const { parsedFiles, isStreaming } = useMemo(() => {
        const parsed = parsePatch(patch, path, fileAction, isLoading)
        return { parsedFiles: parsed.parsedFiles, isStreaming: isLoading || parsed.isStreaming }
    }, [patch, path, isLoading, fileAction])

    if (!path) return null

    return (
        <div className="file-edit-list diff-edit-list space-y-1" data-testid="diff-edit-scroll">
            {parsedFiles.map((file, index) => (
                <FileBlock
                    blockError={blockErrors?.[index]}
                    file={file}
                    isPartial={isLoading}
                    isStreaming={isStreaming}
                    key={`${file.path}-${index}`}
                    startLineNumber={startLineNumbers?.[index]}
                />
            ))}
        </div>
    )
})

/**
 * Renders a file diff block that encountered an error (e.g. SEARCH block not matched).
 * Kept as a separate component so that useState hooks remain top-level per React rules.
 */
const FileBlock = memo<{
    file: Patch
    isStreaming: boolean
    isPartial?: boolean
    startLineNumber?: number
    /** Per-block error message rendered at the bottom of the file block */
    blockError?: string
}>(
    ({ file, isStreaming, isPartial, startLineNumber, blockError }) => {
        const { t } = useUiTranslation()
        const hasError = !!blockError
        const [isExpanded, setIsExpanded] = useState(!!isPartial)
        const scrollContainerRef = useRef<HTMLDivElement>(null)
        const shouldFollowRef = useRef(true)
        const isProgrammaticScrollRef = useRef(false)
        // Once the user has decided, no stream update may override the choice.
        // Auto-expansion previously reasserted itself on every partial frame and
        // fought the collapse the user had just performed.
        const expansionOwnedByUserRef = useRef(false)

        const toggleExpanded = useCallback(() => {
            expansionOwnedByUserRef.current = true
            setIsExpanded((previous) => !previous)
        }, [])

        const streamingContentKey = useMemo(() => buildStreamingKey(file.lines), [file.lines])

        useEffect(() => {
            const container = scrollContainerRef.current
            if (!isExpanded || !isStreaming || !shouldFollowRef.current || !container) return
            isProgrammaticScrollRef.current = true
            container.scrollTop = container.scrollHeight - container.clientHeight
            requestAnimationFrame(() => {
                isProgrammaticScrollRef.current = false
            })
        }, [isExpanded, isStreaming, streamingContentKey])

        useEffect(() => {
            // Auto-expand while streaming, but never force-close on completion:
            // collapsing the moment a batch of parallel replace_in_file cards
            // finishes caused visible layout jumps in the message list.
            if (isPartial && !expansionOwnedByUserRef.current) {
                setIsExpanded(true)
            }
        }, [isPartial])

        const handleScroll = () => {
            const container = scrollContainerRef.current
            if (!container || isProgrammaticScrollRef.current) return
            const { scrollTop, scrollHeight, clientHeight } = container
            shouldFollowRef.current = Math.abs(scrollHeight - clientHeight - scrollTop) < 10
        }

        const pathWithLine = startLineNumber ? `${file.path}:${startLineNumber}` : file.path
        const handleOpenFile = () => {
            if (!file.path) return
            FileServiceClient.openFileRelativePath(StringRequest.create({ value: pathWithLine })).catch(console.error)
        }

        const actionStyle = ACTION_STYLES[file.action as keyof typeof ACTION_STYLES] ?? ACTION_STYLES.default
        const ActionIcon = actionStyle.icon

        const lineNumbers = useMemo(() => {
            if (startLineNumber === undefined) return undefined
            let oldLine = startLineNumber
            let newLine = startLineNumber
            return file.lines.map((line) => {
                const isAddition = line.startsWith("+")
                const isDeletion = line.startsWith("-")
                const isContext = !isAddition && !isDeletion
                if (isDeletion) {
                    const d = oldLine
                    oldLine++
                    return d
                }
                const d = newLine
                newLine++
                if (isContext) oldLine++
                return d
            })
        }, [file.lines, startLineNumber])

        return (
            <div
                className={cn("flex max-h-[80cqh] min-h-7 flex-col overflow-hidden rounded-lg", isExpanded && "bg-foreground/5")}
                data-testid="diff-edit-card">
                <div
                    className={cn(
                        "flex min-h-7 shrink-0 items-center gap-1.5 px-1.5 text-sm",
                        isExpanded ? "bg-foreground/15" : "hover:bg-toolbar-hover",
                    )}>
                    <button
                        aria-expanded={isExpanded}
                        aria-label={t(isExpanded ? "shell.codeAccordian.collapse" : "shell.codeAccordian.expand")}
                        className="flex shrink-0 cursor-pointer items-center gap-1 border-0 bg-transparent p-0.5 text-description"
                        onClick={toggleExpanded}
                        type="button">
                        <ChevronRightIcon className={cn("size-3.5", isExpanded && "rotate-90")} />
                        <ActionIcon className={cn(fileToolIcon, actionStyle.iconClass)} />
                    </button>
                    <TargetTooltip target={pathWithLine}>
                        <button
                            className="min-w-0 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-sm text-foreground hover:text-link hover:underline"
                            onClick={handleOpenFile}
                            type="button">
                            {file.path}
                        </button>
                    </TargetTooltip>
                    <button
                        aria-expanded={isExpanded}
                        aria-label={`${t(isExpanded ? "shell.codeAccordian.collapse" : "shell.codeAccordian.expand")} ${file.path}`}
                        className="flex min-h-7 flex-1 cursor-pointer items-center justify-end gap-2 border-0 bg-transparent p-0 tabular-nums"
                        onClick={toggleExpanded}
                        type="button">
                        {hasError && <span className="text-xs text-error">{file.lines.length}</span>}
                        {!hasError && (file.additions > 0 || file.deletions > 0) && (
                            <DiffStats additions={file.additions} deletions={file.deletions} />
                        )}
                    </button>
                </div>
                {(isExpanded || hasError) && (
                    <div
                        className="card-scroll-inset max-h-80 min-h-0 overflow-auto overscroll-x-contain"
                        data-testid="diff-edit-body"
                        onScroll={handleScroll}
                        ref={scrollContainerRef}>
                        {isExpanded && !hasError && (
                            <div className="font-mono text-xs w-max min-w-full">
                                {file.lines.map((line, index) => (
                                    <DiffLine
                                        key={`${index}-${line.slice(0, 20)}`}
                                        line={line}
                                        lineNumber={lineNumbers?.[index]}
                                    />
                                ))}
                            </div>
                        )}
                        {hasError && isExpanded && (
                            <pre className="ph-no-capture m-0 bg-code p-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere">
                                {file.lines.join("\n")}
                            </pre>
                        )}
                        {hasError && (
                            <div className="border-t border-error/30 bg-error/10 px-2 py-1 text-xs font-bold text-error wrap-anywhere">
                                {blockError}
                            </div>
                        )}
                    </div>
                )}
            </div>
        )
    },
    (prev, next) =>
        prev.isStreaming === next.isStreaming &&
        prev.isPartial === next.isPartial &&
        prev.startLineNumber === next.startLineNumber &&
        prev.blockError === next.blockError &&
        prev.file.path === next.file.path &&
        prev.file.action === next.file.action &&
        prev.file.additions === next.file.additions &&
        prev.file.deletions === next.file.deletions &&
        prev.file.lines === next.file.lines,
)

/**
 * Build a stable signature for streamed diff content updates.
 *
 * @param lines Diff lines currently rendered in the file block.
 * @returns Signature that changes when the stream appends or updates the tail line.
 */
function buildStreamingKey(lines: string[]): string {
    const lastLine = lines.at(-1) ?? ""
    return `${lines.length}:${lastLine}`
}

const DiffStats = memo<{ additions: number; deletions: number }>(({ additions, deletions }) => (
    <span className="inline-flex gap-1.5 whitespace-nowrap text-xs">
        {additions > 0 && <span className="text-success">+{additions}</span>}
        {deletions > 0 && <span className="text-error">-{deletions}</span>}
    </span>
))

interface DiffLineProps {
    line: string
    lineNumber?: number
    showLineNumberColumn?: boolean
    renderCode?: (code: string, deletion: boolean) => ReactNode
}

export const DiffLine = memo<DiffLineProps>(({ line, lineNumber, showLineNumberColumn = true, renderCode }) => {
    const addition = line.startsWith("+")
    const deletion = line.startsWith("-")
    const changed = addition || deletion
    const code = changed ? line.slice(line[1] === " " ? 2 : 1) : line
    const tone = addition ? "text-success" : deletion ? "text-error" : "text-editor-foreground"
    return (
        <div
            className={cn(
                "flex border-l-4 text-xs font-mono",
                addition && "border-l-green-500 bg-green-500/10",
                deletion && "border-l-red-500 bg-red-500/10",
                !changed && "border-l-transparent",
            )}>
            {showLineNumberColumn && (
                <span className={cn("min-w-10 shrink-0 px-1.5 py-0.5 text-right select-none opacity-70", tone)}>
                    {lineNumber ?? ""}
                </span>
            )}
            <span className={cn("w-4 min-w-4 text-center py-0.5 select-none", tone)}>{changed ? line[0] : " "}</span>
            <span className={cn("flex-1 pr-2 py-0.5 whitespace-pre", tone)}>
                {renderCode && changed ? renderCode(code, deletion) : code}
            </span>
        </div>
    )
})

/** Raw streaming and historical edits can still carry the SEARCH/REPLACE protocol. */
function searchBlocks(content: string, partial: boolean): string[][] | undefined {
    if (!/^\s*[-<]/.test(content)) return undefined
    const blocks: string[][] = []
    const lines = content.split(/\r?\n/)
    let markers: { separator: string; skip: string; end: string } | undefined
    let replacing = false
    for (const [index, line] of lines.entries()) {
        const tail = partial && index === lines.length - 1
        const text = line.trim()
        if (!markers) {
            if (!text) continue
            const start = /^(-{7,}|<{7,}) SEARCH>?$/.exec(text)
            if (!start) {
                const prefix = tail && /^(?:-+|<+)(?: ([A-Z]*))?$/.exec(text)
                if (prefix && "SEARCH".startsWith(prefix[1] ?? "")) return blocks.length ? blocks : [[]]
                return undefined
            }
            const width = start[1].length
            const closing = start[1][0] === "<" ? ">" : "+"
            markers = { separator: "=".repeat(width), skip: `${".".repeat(width)} SKIP`, end: `${closing.repeat(width)} REPLACE` }
            replacing = false
            blocks.push([])
            continue
        }
        if (!replacing && text === markers.separator) {
            replacing = true
        } else if (replacing && (text === markers.end || text === `${markers.end}>`)) {
            markers = undefined
        } else if (!replacing && text === markers.skip) {
        } else {
            // A delimiter split across chunks must not briefly appear as an extra changed line.
            if (tail) {
                const pending = replacing
                    ? markers.end.startsWith(text)
                    : markers.separator.startsWith(text) || markers.skip.startsWith(text)
                if (pending) break
            }
            blocks[blocks.length - 1].push(`${replacing ? "+" : "-"} ${line}`)
        }
    }
    return blocks
}

interface ParseResult {
    parsedFiles: Patch[]
    isStreaming: boolean
}

function parsePatch(patch: string | string[], path: string, action?: string, partial = false): ParseResult {
    const fileAction = action || "Update"
    const block = (lines: string[]): Patch => ({
        action: fileAction,
        path,
        lines,
        additions: lines.filter((line) => line.startsWith("+")).length,
        deletions: lines.filter((line) => line.startsWith("-")).length,
    })
    const raw = (value: string, tail: boolean) => (fileAction === "Update" ? searchBlocks(value, partial && tail) : undefined)
    if (Array.isArray(patch)) {
        const files = patch.flatMap((value, index) => raw(value, index === patch.length - 1) ?? [value.split(/\r?\n/)]).map(block)
        return { parsedFiles: files, isStreaming: false }
    }

    const edits = raw(patch, true)
    if (edits) return { parsedFiles: edits.map(block), isStreaming: false }
    const patchStr = patch
    if (patchStr.includes(MARKERS.NEW_BEGIN)) {
        const endIndex = patchStr.indexOf(MARKERS.NEW_END)
        const isComplete = endIndex !== -1
        const beginIndex = patchStr.indexOf(MARKERS.NEW_BEGIN)
        const contentStart = beginIndex + MARKERS.NEW_BEGIN.length
        const contentEnd = isComplete ? endIndex : patchStr.length
        const patchContent = patchStr.substring(contentStart, contentEnd).trim()
        const parsed = parseNewFormat(patchContent)
        if (parsed.length > 0) return { parsedFiles: parsed, isStreaming: !isComplete }
    }
    if (path && patchStr) {
        const blocks = patchStr.split(/\n\n+/).filter((value) => value.trim())
        return {
            parsedFiles: (blocks.length ? blocks : [patchStr]).map((value) => block(value.split(/\r?\n/))),
            isStreaming: false,
        }
    }
    return { parsedFiles: [], isStreaming: false }
}

function parseNewFormat(content: string): Patch[] {
    const files: Patch[] = []
    const lines = content.split("\n")
    let currentFile: { action: string; path: string } | null = null
    let currentChunk: Patch | null = null
    const push = () => {
        if (currentChunk && currentChunk.lines.length > 0) files.push(currentChunk)
    }
    const startChunk = () => {
        if (!currentFile) return
        push()
        currentChunk = { action: currentFile.action, path: currentFile.path, lines: [], additions: 0, deletions: 0 }
    }
    for (const line of lines) {
        const fm = line.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/)
        if (fm) {
            push()
            currentFile = { action: fm[1], path: fm[2].trim() }
            currentChunk = null
        } else if (line.trim().startsWith("@@")) {
            startChunk()
        } else if (currentFile && line.trim()) {
            if (!currentChunk)
                currentChunk = { action: currentFile.action, path: currentFile.path, lines: [], additions: 0, deletions: 0 }
            currentChunk.lines.push(line)
            if (line[0] === "+") currentChunk.additions++
            else if (line[0] === "-") currentChunk.deletions++
        }
    }
    push()
    return files
}

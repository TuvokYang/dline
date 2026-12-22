import { ChevronDownIcon, ChevronRightIcon } from "lucide-react"
import { memo, useEffect, useMemo, useRef } from "react"
import CodeBlock from "@/components/common/CodeBlock"
import { useWorkspaceDisplayPath } from "@/hooks/useWorkspaceDisplayPath"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { getLanguageFromPath } from "@/utils/getLanguageFromPath"
import { Button } from "../ui/button"

interface CodeAccordianProps {
    code?: string
    diff?: string
    fileEdit?: boolean
    language?: string | undefined
    path?: string
    isFeedback?: boolean
    isConsoleLogs?: boolean
    isExpanded: boolean
    onToggleExpand: () => void
    isLoading?: boolean
}

/*
We need to remove leading non-alphanumeric characters from the path in order for our leading ellipses trick to work.
^: Anchors the match to the start of the string.
[^a-zA-Z0-9]+: Matches one or more characters that are not alphanumeric.
The replace method removes these matched characters, effectively trimming the string up to the first alphanumeric character.
*/
export const cleanPathPrefix = (path: string): string => path.replace(/^\.\//, "")

const CodeAccordian = ({
    code,
    diff,
    fileEdit,
    language,
    path,
    isFeedback,
    isConsoleLogs,
    isExpanded,
    onToggleExpand,
    isLoading,
}: CodeAccordianProps) => {
    const { t } = useUiTranslation()
    const codeContainerRef = useRef<HTMLDivElement>(null)
    const formatPath = useWorkspaceDisplayPath()

    const inferredLanguage = useMemo(
        () => code && (language ?? (path ? getLanguageFromPath(path) : undefined)),
        [path, language, code],
    )

    const numberOfEdits = useMemo(() => {
        if (code) {
            return (code.match(/[-]{3,} SEARCH/g) || []).length || undefined
        }
        return undefined
    }, [code])

    // Auto-scroll to bottom when content grows during streaming.
    // Use rAF to wait for CodeBlock's async highlighting to finish DOM updates.
    useEffect(() => {
        const container = codeContainerRef.current
        if (!isLoading || !isExpanded || !container) {
            return
        }
        requestAnimationFrame(() => {
            container.scrollTop = container.scrollHeight - container.clientHeight
        })
    }, [isLoading, isExpanded])

    return (
        <div
            className={cn(
                "flex max-h-[60vh] min-h-0 flex-col overflow-hidden",
                fileEdit ? "file-edit-list rounded-lg" : "bg-code rounded-xs border border-editor-group-border",
            )}>
            {(path || isFeedback || isConsoleLogs) && (
                <Button
                    aria-expanded={isExpanded}
                    aria-label={t(isExpanded ? "shell.codeAccordian.collapse" : "shell.codeAccordian.expand")}
                    className={cn(
                        "text-description flex shrink-0 items-center cursor-pointer select-none w-full px-2.5",
                        fileEdit ? "h-auto min-h-7 py-0.5 aria-expanded:bg-foreground/15 hover:bg-toolbar-hover" : "py-[9px]",
                        isLoading && "cursor-wait opacity-70",
                    )}
                    onClick={isLoading ? undefined : onToggleExpand}
                    onKeyDown={(e) => {
                        if (!isLoading) {
                            e.preventDefault()
                            if (e.key === "Enter" || e.key === " ") {
                                e.stopPropagation()
                                onToggleExpand()
                            }
                        }
                    }}
                    tabIndex={0}
                    title={fileEdit ? path : undefined}
                    variant="text">
                    {isFeedback || isConsoleLogs ? (
                        <div className="flex items-center">
                            <span className={`mr-1.5 codicon codicon-${isFeedback ? "feedback" : "output"}`} />
                            <span className="whitespace-nowrap overflow-hidden text-ellipsis mr-2">
                                {t(isFeedback ? "shell.codeAccordian.userEdits" : "shell.codeAccordian.consoleLogs")}
                            </span>
                        </div>
                    ) : (
                        <span className="whitespace-nowrap overflow-hidden text-ellipsis mr-2 [direction: rtl] text-left">
                            {`${formatPath(path ?? "")}\u200E`}
                        </span>
                    )}
                    <div className="grow" />
                    {numberOfEdits !== undefined && (
                        <div className="flex items-center mr-2 text-description">
                            <span className="codicon codicon-diff-single mr-1" />
                            <span>{numberOfEdits}</span>
                        </div>
                    )}
                    {isExpanded ? <ChevronDownIcon className="size-4" /> : <ChevronRightIcon className="size-4" />}
                </Button>
            )}
            {(!(path || isFeedback || isConsoleLogs) || isExpanded) && (
                <div
                    className="card-scroll-inset min-h-0 overflow-auto overscroll-x-contain max-w-full [--code-block-padding:5px_10px]"
                    ref={codeContainerRef}>
                    <CodeBlock
                        source={`${"```"}${diff !== undefined ? "diff" : inferredLanguage}\n${(
                            code ?? diff ?? ""
                        ).trim()}\n${"```"}`}
                    />
                </div>
            )}
        </div>
    )
}

// memo does shallow comparison of props, so if you need it to re-render when a nested object changes, you need to pass a custom comparison function
export default memo(CodeAccordian)

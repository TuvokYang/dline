import { type HostedCodeExecutionOperation, outputChunks } from "@shared/code-execution-tools"
import type { UiSayTool } from "@shared/ExtensionMessage"
import { ChevronDownIcon, ChevronRightIcon, TerminalIcon } from "lucide-react"
import { useState } from "react"
import { type UiTranslator } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import ToolCardHeader from "./ToolCardHeader"

interface CodeExecutionRowProps {
    pendingApproval: boolean
    codeExecution?: UiSayTool["codeExecution"]
    /** Message-level fallback used when the provider never described the call. */
    description?: string
}

/**
 * Each operation names its own title, bound to the surface's translator.
 *
 * The key and its `ask` argument are chosen together here so a computed key never
 * has to be matched against an argument type the public translator cannot correlate.
 */
function operationTitle(operation: HostedCodeExecutionOperation | undefined, ask: boolean, t: UiTranslator): string {
    switch (operation?.type) {
        case "bash":
            return t("chatRows.codeExecution.title.bash", { ask })
        case "text_editor":
            return t("chatRows.codeExecution.title.textEditor", { ask })
        default:
            return t("chatRows.codeExecution.title.code", { ask })
    }
}

/** The exact text submitted to the provider, which is what makes a failed run diagnosable. */
function submittedText(operation: HostedCodeExecutionOperation | undefined, fallback: string | undefined): string {
    switch (operation?.type) {
        case "code":
            return operation.code
        case "bash":
            return operation.command
        case "text_editor":
            return operation.path ? `${operation.command} ${operation.path}` : operation.command
        default:
            return fallback ?? ""
    }
}

function OutputBlock({ stream, text }: { stream: "stdout" | "stderr"; text: string }) {
    const { t } = useUiTranslation()
    const tone = stream === "stderr" ? "text-[color:var(--tool-error)]" : "text-[color:var(--tool-success)]"
    return (
        <div
            aria-label={t(`chatRows.codeExecution.${stream}`)}
            className={`ph-no-capture min-w-0 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere ${tone}`}
            data-stream={stream}
            role="group">
            {text}
        </div>
    )
}

const CodeExecutionRow = ({ pendingApproval, codeExecution, description }: CodeExecutionRowProps) => {
    const { t } = useUiTranslation()
    const source = codeExecution?.source
    const sourceLabel = source ? `${source.label} (${t("chatRows.webSearch.execution.hosted")})` : undefined
    const operation = codeExecution?.operation
    const code = submittedText(operation, description)
    const output = codeExecution?.output
    const chunks = outputChunks(output)
    const hasOutput = output && (chunks.length > 0 || output.returnCode !== undefined || (output.files?.length ?? 0) > 0)
    const exitCode =
        output?.returnCode === undefined ? undefined : t("chatRows.codeExecution.exitCode", { code: output.returnCode })
    const [outputExpanded, setOutputExpanded] = useState(true)
    const toggleOutput = () => setOutputExpanded((expanded) => !expanded)

    return (
        <ToolCardHeader
            error={codeExecution?.error}
            errorCode={codeExecution?.errorCode}
            icon={<TerminalIcon className="size-4" />}
            kind="code-execution"
            pendingApproval={pendingApproval}
            result={exitCode}
            status={codeExecution?.status}
            title={operationTitle(operation, pendingApproval, t)}>
            <div className="space-y-2">
                {sourceLabel && <div className="text-xs font-semibold text-description">{sourceLabel}</div>}
                {hasOutput && (
                    <>
                        <button
                            aria-expanded={outputExpanded}
                            aria-label={
                                outputExpanded
                                    ? t("chatRows.codeExecution.collapseOutput")
                                    : t("chatRows.codeExecution.expandOutput")
                            }
                            className="flex w-full cursor-pointer items-center gap-1 border-0 border-t border-editor-widget-border/50 bg-transparent pt-2 text-left text-xs text-description"
                            data-testid="code-execution-output-toggle"
                            onClick={toggleOutput}
                            type="button">
                            {outputExpanded ? (
                                <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0" />
                            ) : (
                                <ChevronRightIcon aria-hidden="true" className="size-3 shrink-0" />
                            )}
                            <span>
                                {outputExpanded ? t("chatRows.codeExecution.hideOutput") : t("chatRows.codeExecution.showOutput")}
                            </span>
                        </button>
                        {outputExpanded && (
                            <div
                                className="min-h-0 max-h-48 flex-1 space-y-0.5 overflow-y-auto"
                                data-testid="code-execution-output">
                                {chunks.map(({ stream, text }, index) => (
                                    <OutputBlock key={index} stream={stream} text={text} />
                                ))}
                                {exitCode && (
                                    <div className="text-xs text-description" data-testid="code-execution-return-code">
                                        {exitCode}
                                    </div>
                                )}
                                {(output.files?.length ?? 0) > 0 && (
                                    <div className="space-y-0.5">
                                        <div className="text-xs font-semibold text-description">
                                            {t("chatRows.codeExecution.files")}
                                        </div>
                                        {output.files?.map((file) => (
                                            <div className="ph-no-capture break-all font-mono text-xs" key={file}>
                                                {file}
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        )}
                    </>
                )}
                {code && (
                    <pre
                        className="ph-no-capture m-0 max-h-48 overflow-auto bg-transparent whitespace-pre-wrap break-words font-mono text-xs"
                        data-testid="code-execution-code">
                        {code}
                    </pre>
                )}
            </div>
        </ToolCardHeader>
    )
}

export default CodeExecutionRow

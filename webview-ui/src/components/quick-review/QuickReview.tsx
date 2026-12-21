import {
    CheckIcon,
    ChevronDownIcon,
    ChevronUpIcon,
    ExternalLinkIcon,
    FolderIcon,
    MessageCircleQuestionIcon,
    ShieldCheckIcon,
    TerminalIcon,
    XIcon,
} from "lucide-react"
import { useId, useState } from "react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { ToolStatusIcon, toolIcon } from "@/components/chat/ToolPresentation"
import { TaskHover } from "@/components/chat/task-header/TaskHover"
import { NotificationBrand } from "@/components/common/NotificationBrand"
import { TargetTooltip } from "@/components/common/TargetLink"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"

type Question = { kind: "question"; prompt: string; options: readonly { id: string; label: string }[] }
type Command = { kind: "command"; command: string; directory: string; reason?: string }
type Tool = { kind: "tool"; tool: string; detail: string }

export type ReviewRequest = {
    id: string
    taskId: string
    taskTitle: string
    checklist?: string
    workspace: string
    remote?: string
    content: Question | Command | Tool
}

export type ReviewDecision = { action: "approve" | "reject"; text: string } | { action: "reply"; optionId: string; text: string }

export type ReviewState = "waiting" | "sending" | "failed" | "approved" | "rejected" | "answered" | "expired" | "resolved"

export type ReviewItem = ReviewRequest & { state: ReviewState; hidden?: boolean }
interface ReviewProps {
    items: readonly ReviewItem[]
    onDismiss(id: string): void
    onFocusTask(id: string): void
    onSubmit(id: string, decision: ReviewDecision): void
}

const status = {
    waiting: "pending",
    sending: "running",
    failed: "failed",
    approved: "success",
    rejected: "cancelled",
    answered: "success",
    expired: "interrupted",
    resolved: "completed",
} as const

function isPending(state: ReviewState) {
    return state === "waiting" || state === "failed" || state === "sending"
}

const actionStyle = "min-h-7 gap-1.5 rounded-sm border-0 px-3 text-sm font-medium [&_svg]:size-3.5"
const keyboardFocus = "focus-visible:outline-1 focus-visible:-outline-offset-2 focus-visible:outline-border"

interface RequestProps<T> {
    content: T
    busy: boolean
    submit(decision: ReviewDecision): void
}

function ReviewNote({ busy, text, edit }: { busy: boolean; text: string; edit(value: string): void }) {
    const { t } = useUiTranslation()
    return (
        <textarea
            aria-label={t("quickReview.note")}
            className="ph-no-capture box-border max-h-40 min-h-10 w-full resize-y rounded-sm border border-foreground/20 bg-input-background px-2 py-1.5 font-base text-sm leading-5 text-input-foreground placeholder:text-input-placeholder focus:border-border focus:outline-1 focus:outline-border"
            disabled={busy}
            onChange={(event) => edit(event.currentTarget.value)}
            placeholder={t("quickReview.placeholder")}
            rows={2}
            value={text}
        />
    )
}

function ApprovalReview({ content, busy, submit }: RequestProps<Command | Tool>) {
    const { t } = useUiTranslation()
    const [text, setText] = useState("")
    return (
        <>
            {content.kind === "command" ? (
                <>
                    <div className="flex items-center gap-1.5 font-medium">
                        <TerminalIcon aria-hidden className={toolIcon} />
                        {t("quickReview.command")}
                    </div>
                    {content.reason && (
                        <div className="ph-no-capture text-sm whitespace-pre-wrap wrap-anywhere">{content.reason}</div>
                    )}
                    <div className="overflow-hidden rounded-sm border border-foreground/15 bg-code">
                        <div className="flex items-start gap-1.5 border-b border-foreground/10 px-2.5 py-1.5 text-xs text-foreground/80">
                            <FolderIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                            <span className="shrink-0">{t("chatRows.common.workingDirectory")}</span>
                            <span className="ph-no-capture min-w-0 font-mono wrap-anywhere">{content.directory}</span>
                        </div>
                        <pre className="ph-no-capture m-0 max-h-44 overflow-auto p-2.5 font-mono text-sm leading-5 whitespace-pre-wrap text-code-foreground wrap-anywhere">
                            {content.command}
                        </pre>
                    </div>
                </>
            ) : (
                <>
                    <div className="ph-no-capture flex items-start gap-1.5 font-medium wrap-anywhere">
                        <ShieldCheckIcon aria-hidden className={toolIcon} />
                        {t("quickReview.tool", { tool: content.tool })}
                    </div>
                    <div className="ph-no-capture max-h-44 overflow-auto whitespace-pre-wrap wrap-anywhere">{content.detail}</div>
                </>
            )}
            <ReviewNote busy={busy} edit={setText} text={text} />
            <div className="flex flex-wrap justify-end gap-2 pt-0.5">
                <Button
                    className={actionStyle}
                    disabled={busy}
                    onClick={() => submit({ action: "reject", text })}
                    type="button"
                    variant="secondary">
                    <XIcon aria-hidden />
                    {t("quickReview.deny")}
                </Button>
                <Button className={actionStyle} disabled={busy} onClick={() => submit({ action: "approve", text })} type="button">
                    <CheckIcon aria-hidden />
                    {t("quickReview.allow")}
                </Button>
            </div>
        </>
    )
}

function QuestionReview({ content, busy, submit, focus }: RequestProps<Question> & { focus: () => void }) {
    const { t } = useUiTranslation()
    const [optionId, setOptionId] = useState<string>()
    const [text, setText] = useState("")
    return (
        <>
            <div className="ph-no-capture min-w-0 overflow-x-auto wrap-anywhere [&_p]:my-1 [&_p]:whitespace-pre-wrap [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-5 [&_ol]:pl-5 [&_code]:font-mono [&_pre]:whitespace-pre-wrap">
                <ReactMarkdown
                    components={{
                        // This surface has approval authority. Never navigate it to model-supplied URLs.
                        a: ({ href, children }) =>
                            href ? (
                                <TargetTooltip target={href}>
                                    <button
                                        className="cursor-pointer text-left text-link underline"
                                        onClick={focus}
                                        type="button">
                                        {children}
                                        <span className="sr-only"> · {t("quickReview.focus")}</span>
                                    </button>
                                </TargetTooltip>
                            ) : (
                                <>{children}</>
                            ),
                        img: ({ alt }) => <>{alt}</>,
                    }}
                    remarkPlugins={[remarkGfm]}
                    skipHtml>
                    {content.prompt}
                </ReactMarkdown>
            </div>
            <fieldset aria-label={t("quickReview.choose")} className="m-0 flex min-w-0 flex-col gap-1 border-0 p-0">
                {content.options.map(({ id, label }) => (
                    <button
                        aria-pressed={optionId === id}
                        className={cn(
                            "group flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-sm border border-transparent bg-foreground/5 px-2 py-1.5 text-left text-sm leading-5 text-foreground enabled:hover:bg-foreground/10 disabled:cursor-default aria-pressed:border-border aria-pressed:bg-border/10",
                            keyboardFocus,
                        )}
                        disabled={busy}
                        key={id}
                        onClick={() => {
                            setOptionId(id)
                            submit({ action: "reply", optionId: id, text })
                        }}
                        type="button">
                        <span className="mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border border-foreground/50 group-aria-pressed:border-border group-aria-pressed:bg-button-background group-aria-pressed:text-button-foreground">
                            {optionId === id && <CheckIcon aria-hidden className="size-3" strokeWidth={3} />}
                        </span>
                        <span className="ph-no-capture min-w-0 whitespace-pre-wrap wrap-anywhere">{label}</span>
                    </button>
                ))}
            </fieldset>
            <ReviewNote busy={busy} edit={setText} text={text} />
            <span className="text-xs text-foreground/75">{t("quickReview.choose")}</span>
        </>
    )
}

function ReviewCard({ item, onSubmit, onDismiss, onFocusTask }: Omit<ReviewProps, "items"> & { item: ReviewItem }) {
    const { t } = useUiTranslation()
    const [expanded, setExpanded] = useState(true)
    const bodyId = useId()
    const { content, state } = item
    const pending = isPending(state)
    const busy = state === "sending"
    const approval = content.kind !== "question"
    const Icon = approval ? ShieldCheckIcon : MessageCircleQuestionIcon
    const label =
        state === "waiting" || state === "failed"
            ? t(approval ? "quickReview.approval" : "quickReview.question")
            : t(`quickReview.${state}`)
    const submit = (decision: ReviewDecision) => onSubmit(item.id, decision)
    return (
        <article
            aria-label={item.taskTitle}
            className="min-w-0 overflow-hidden rounded-[14px] border border-foreground/15 bg-background px-3.5 py-3 text-foreground"
            hidden={item.hidden}>
            <header className="flex min-h-6 items-center gap-1 text-[12px] leading-[20px] text-foreground/90">
                <NotificationBrand remote={item.remote} workspace={item.workspace} />
                <span className="ml-auto" />
                <Tooltip>
                    <TooltipTrigger asChild>
                        <button
                            aria-label={t("quickReview.focus")}
                            className={iconButton}
                            onClick={() => onFocusTask(item.id)}
                            type="button">
                            <ExternalLinkIcon aria-hidden className="size-[15px]" />
                        </button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">{t("quickReview.focus")}</TooltipContent>
                </Tooltip>
                {pending && (
                    <button
                        aria-controls={bodyId}
                        aria-expanded={expanded}
                        aria-label={item.taskTitle}
                        className={iconButton}
                        onClick={() => setExpanded(!expanded)}
                        type="button">
                        {expanded ? (
                            <ChevronUpIcon aria-hidden className={toolIcon} />
                        ) : (
                            <ChevronDownIcon aria-hidden className={toolIcon} />
                        )}
                    </button>
                )}
                <Tooltip>
                    <TooltipTrigger asChild>
                        <button
                            aria-label={t("quickReview.close")}
                            className={iconButton}
                            onClick={() => onDismiss(item.id)}
                            type="button">
                            <XIcon aria-hidden className={toolIcon} />
                        </button>
                    </TooltipTrigger>
                    <TooltipContent side="left">{t("quickReview.close")}</TooltipContent>
                </Tooltip>
            </header>
            <TaskHover checklist={item.checklist} taskId={item.taskId} text={item.taskTitle}>
                <div
                    className={cn(
                        "ph-no-capture mt-1.5 line-clamp-2 cursor-help rounded-sm text-sm leading-5 wrap-anywhere",
                        keyboardFocus,
                    )}>
                    {item.taskTitle}
                </div>
            </TaskHover>
            <div className="mt-2 flex items-center border-t border-foreground/10 pt-2">
                <span
                    aria-live="polite"
                    className={cn(
                        "inline-flex items-center gap-1 text-sm font-semibold",
                        state === "waiting" && (approval ? "text-[color:var(--tool-running)]" : "text-[color:var(--tool-wait)]"),
                    )}>
                    {state === "waiting" ? <Icon aria-hidden className={toolIcon} /> : <ToolStatusIcon status={status[state]} />}
                    {label}
                </span>
            </div>
            {pending && (
                <div hidden={!expanded} id={bodyId}>
                    <div aria-busy={busy} className="mt-2 flex min-w-0 flex-col gap-2 text-base leading-5">
                        {state === "failed" && (
                            <span className="text-sm text-[color:var(--tool-error)]" role="alert">
                                {t("quickReview.failure")}
                            </span>
                        )}
                        {content.kind === "question" ? (
                            <QuestionReview busy={busy} content={content} focus={() => onFocusTask(item.id)} submit={submit} />
                        ) : (
                            <ApprovalReview busy={busy} content={content} submit={submit} />
                        )}
                    </div>
                </div>
            )}
        </article>
    )
}

const iconButton = cn(
    "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent p-0 text-foreground hover:bg-toolbar-hover",
    keyboardFocus,
)

/** Each notification owns its draft. Dismissing it must not answer or clear another request. */
export function QuickReview({ items, ...actions }: ReviewProps) {
    const { t } = useUiTranslation()
    return (
        <section aria-label={t("quickReview.title")} className="max-h-full min-w-0 overflow-y-auto overscroll-contain">
            <div className="flex flex-col gap-3 p-1">
                {items.map((item) => (
                    <ReviewCard item={item} key={item.id} {...actions} />
                ))}
            </div>
        </section>
    )
}

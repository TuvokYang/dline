import { type ReactElement, useCallback, useId, useRef, useState } from "react"
import { checklistSections } from "@/components/common/checklistSections"
import { ImageHoverContext } from "@/components/common/ImagePreviewTooltip"
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card"
import { TOOLTIP_OPEN_DELAY_MS } from "@/components/ui/tooltip"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"

interface TaskHoverProps {
    taskId?: string
    text?: string
    checklist?: string
    children: ReactElement
}

function TaskChecklist({ text }: { text: string }) {
    const { t } = useUiTranslation()
    const sections = checklistSections(text)
    const items = sections.flatMap((section) => section.items)
    if (!items.length) return null
    return (
        <>
            <dt className="mt-3 mb-1 flex items-center gap-2 font-semibold">
                {t("chatInput.focus.todoList")}
                <span className="tabular-nums">
                    {items.filter((item) => item.checked).length}/{items.length}
                </span>
            </dt>
            <dd className="m-0 space-y-1.5 leading-5 wrap-anywhere">
                {sections.map(({ heading, items }) => (
                    <div key={items[0].line}>
                        {heading && <div className="font-medium">{heading}</div>}
                        <ul className={heading ? "m-0 list-none pl-4" : "m-0 list-none p-0"}>
                            {items.map((item) => (
                                <li className="flex items-start gap-1.5" key={item.line}>
                                    <span aria-hidden className="shrink-0">
                                        {item.checked ? "●" : "○"}
                                    </span>
                                    <span className="sr-only">
                                        {t(item.checked ? "chatRows.common.status.completed" : "chatInput.focus.placeholder")}
                                    </span>
                                    <span>{item.text}</span>
                                </li>
                            ))}
                        </ul>
                    </div>
                ))}
            </dd>
        </>
    )
}

export function TaskHover({ taskId, text, checklist, children }: TaskHoverProps) {
    const { t } = useUiTranslation()
    const detailsId = useId()
    const [open, setOpen] = useState(false)
    const [overImage, setOverImage] = useState(false)
    const suppressNextFocusOpen = useRef(false)
    const keyboardFocused = useRef(false)
    const pointerMovedInTrigger = useRef(false)

    const handleOpenChange = useCallback((nextOpen: boolean) => {
        if (!nextOpen) {
            setOpen(false)
            return
        }
        // Reject hover opens caused by layout shifts sliding the trigger under a
        // stationary cursor and focus opens caused by clicking the header to toggle it.
        if (suppressNextFocusOpen.current) {
            suppressNextFocusOpen.current = false
            return
        }
        if (!keyboardFocused.current && !pointerMovedInTrigger.current) {
            return
        }
        setOpen(true)
    }, [])

    return (
        <HoverCard onOpenChange={handleOpenChange} open={open && !overImage} openDelay={TOOLTIP_OPEN_DELAY_MS}>
            <ImageHoverContext.Provider value={setOverImage}>
                <HoverCardTrigger
                    aria-describedby={detailsId}
                    aria-label={t("chatInput.header.details")}
                    asChild
                    onBlur={() => {
                        keyboardFocused.current = false
                        suppressNextFocusOpen.current = false
                    }}
                    onClick={() => {
                        suppressNextFocusOpen.current = false
                        pointerMovedInTrigger.current = false
                        setOpen(false)
                    }}
                    onFocus={() => {
                        if (suppressNextFocusOpen.current) {
                            keyboardFocused.current = false
                            return
                        }
                        keyboardFocused.current = true
                    }}
                    onPointerDown={() => {
                        suppressNextFocusOpen.current = true
                        keyboardFocused.current = false
                        pointerMovedInTrigger.current = false
                        setOpen(false)
                    }}
                    onPointerEnter={() => {
                        pointerMovedInTrigger.current = false
                    }}
                    onPointerLeave={() => {
                        pointerMovedInTrigger.current = false
                        suppressNextFocusOpen.current = false
                        // Leaving the entire title must not reveal a suppressed hover.
                        if (overImage) {
                            setOpen(false)
                            setOverImage(false)
                        }
                    }}
                    onPointerMove={() => {
                        pointerMovedInTrigger.current = true
                    }}
                    tabIndex={0}>
                    {children}
                </HoverCardTrigger>
            </ImageHoverContext.Provider>
            <HoverCardContent
                align="start"
                arrowClassName="hidden"
                className="ph-no-capture w-[min(28rem,calc(100vw-2rem))] max-h-[min(60vh,var(--radix-hover-card-content-available-height))] overflow-y-auto overscroll-contain text-xs"
                collisionPadding={8}
                id={detailsId}
                role="tooltip"
                side="bottom">
                <dl className="m-0 select-text">
                    <dt className="text-description mb-1">{t("chatInput.header.taskId")}</dt>
                    <dd className="m-0 font-mono whitespace-pre-wrap break-all">
                        {taskId || t("chatInput.header.idUnavailable")}
                    </dd>
                    <dt className="text-description mt-3 mb-1">{t("chatInput.header.fullText")}</dt>
                    <dd className="m-0 whitespace-pre-wrap break-words">{text}</dd>
                    {checklist && <TaskChecklist text={checklist} />}
                </dl>
            </HoverCardContent>
        </HoverCard>
    )
}

import { cn } from "@heroui/react"
import { CheckIcon, CircleIcon } from "lucide-react"
import React, { useEffect, useRef } from "react"
import { checklistSections } from "./checklistSections"
import LightMarkdown from "./LightMarkdown"

interface ChecklistRendererProps {
    text: string
    renderTime?: (item: number) => React.ReactNode
    /** Only the live task header follows the latest change. Inline snapshots never scroll their parent. */
    scrollRef?: React.RefObject<HTMLDivElement>
}

const ChecklistRenderer: React.FC<ChecklistRendererProps> = ({ text, scrollRef, renderTime }) => {
    const latestItem = useRef<HTMLDivElement>(null)
    const lastScroll = useRef(Number.NEGATIVE_INFINITY)

    const sections = checklistSections(text)

    const items = sections.flatMap((section) => section.items)
    const completed = items.reduce((last, item, index) => (item.checked ? index : last), -1)
    const latest = items[completed]
    const indices = renderTime && new Map(items.map((item, index) => [item, index]))

    // Follow new progress in the shared scroll area, but do not interrupt manual scrolling.
    useEffect(() => {
        const panel = scrollRef?.current
        if (!panel) return
        const onScroll = () => {
            lastScroll.current = performance.now()
        }
        panel.addEventListener("scroll", onScroll)
        return () => panel.removeEventListener("scroll", onScroll)
    }, [scrollRef])

    useEffect(() => {
        if (!scrollRef?.current || items.length < 10 || performance.now() - lastScroll.current < 1000) return
        latestItem.current?.scrollIntoView({ behavior: "smooth", block: "nearest" })
    }, [completed, items.length, scrollRef])

    if (items.length === 0) {
        // If no checklist items found, return the original text
        return <div style={{ whiteSpace: "pre-wrap" }}>{text}</div>
    }

    return (
        <div className="flex flex-col gap-1 text-sm" style={{ lineHeight: "1.3" }}>
            {sections.map((section, sectionIdx) => (
                <div className="flex flex-col gap-0.5" key={`section-${sectionIdx}`}>
                    {section.heading && (
                        <div className="text-xs font-semibold text-muted-foreground/80 pt-1 pb-0.5 first:pt-0 group-hover/checklist:text-foreground">
                            {section.heading}
                        </div>
                    )}
                    {section.items.map((item, itemIdx) => {
                        return (
                            <div
                                className="flex min-w-0 items-center gap-1.5 p-0.5"
                                data-checked={item.checked}
                                key={`checklist-item-${sectionIdx}-${itemIdx}`}
                                ref={item === latest ? latestItem : undefined}>
                                <span className={cn("text-sm shrink-0", item.checked ? "text-success" : "text-foreground")}>
                                    {item.checked ? <CheckIcon size={10} /> : <CircleIcon size={10} />}
                                </span>
                                <div
                                    className={cn(
                                        "text-sm min-w-0 wrap-anywhere flex-1 leading-5",
                                        item.checked
                                            ? "text-description group-hover/checklist:text-foreground"
                                            : "text-foreground",
                                    )}>
                                    <LightMarkdown compact text={item.text} />
                                </div>
                                {indices && renderTime(indices.get(item)!)}
                            </div>
                        )
                    })}
                </div>
            ))}
        </div>
    )
}

export default ChecklistRenderer

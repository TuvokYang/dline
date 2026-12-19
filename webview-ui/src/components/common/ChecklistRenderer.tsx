import { cn } from "@heroui/react"
import { parseFocusChainItem } from "@shared/focus-chain-utils"
import { CheckIcon, CircleIcon } from "lucide-react"
import React, { useEffect, useRef } from "react"
import LightMarkdown from "./LightMarkdown"

interface ChecklistRendererProps {
    text: string
    /** Only the live task header follows the latest change. Inline snapshots never scroll their parent. */
    scrollRef?: React.RefObject<HTMLDivElement>
}

interface ChecklistItem {
    checked: boolean
    text: string
}

interface ChecklistSection {
    heading: string | null
    items: ChecklistItem[]
}

const ChecklistRenderer: React.FC<ChecklistRendererProps> = ({ text, scrollRef }) => {
    const latestItem = useRef<HTMLDivElement>(null)
    const lastScroll = useRef(Number.NEGATIVE_INFINITY)

    const parseChecklistSections = (text: string): ChecklistSection[] => {
        const lines = text.split("\n")
        const sections: ChecklistSection[] = []
        let currentHeading: string | null = null
        let currentItems: ChecklistItem[] = []

        for (const line of lines) {
            const trimmedLine = line.trim()
            if (!trimmedLine) {
                continue
            }

            // Match ## headings as section titles
            if (trimmedLine.startsWith("## ")) {
                // Save previous section if it has items
                if (currentItems.length > 0) {
                    sections.push({ heading: currentHeading, items: [...currentItems] })
                }
                currentHeading = trimmedLine.replace(/^##\s+/, "")
                currentItems = []
                continue
            }

            // Match # headings as main title
            if (trimmedLine.startsWith("# ")) {
                if (currentItems.length > 0) {
                    sections.push({ heading: currentHeading, items: [...currentItems] })
                }
                currentHeading = trimmedLine.replace(/^#\s+/, "")
                currentItems = []
                continue
            }

            const parsed = parseFocusChainItem(trimmedLine)
            if (parsed) {
                currentItems.push({ checked: parsed.checked, text: parsed.text })
            }
        }

        // Save last section
        if (currentItems.length > 0) {
            sections.push({ heading: currentHeading, items: [...currentItems] })
        }

        return sections
    }

    const sections = parseChecklistSections(text)

    const items = sections.flatMap((section) => section.items)
    const completed = items.reduce((last, item, index) => (item.checked ? index : last), -1)
    const latest = items[completed]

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
                            </div>
                        )
                    })}
                </div>
            ))}
        </div>
    )
}

export default ChecklistRenderer

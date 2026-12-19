import { parseFocusChainItem } from "@shared/focus-chain-utils"

interface ChecklistSection {
    heading: string | null
    items: { line: number; checked: boolean; text: string }[]
}

/** Only retain headings that own items. Timing comments are not checklist entries. */
export function checklistSections(text: string): ChecklistSection[] {
    const sections: ChecklistSection[] = []
    let section: ChecklistSection = { heading: null, items: [] }
    for (const [line, raw] of text.split("\n").entries()) {
        const value = raw.trim()
        if (value.startsWith("# ") || value.startsWith("## ")) {
            section = { heading: value.replace(/^#{1,2}\s+/, ""), items: [] }
            continue
        }
        const item = parseFocusChainItem(value)
        if (!item) continue
        if (!section.items.length) sections.push(section)
        section.items.push({ line, ...item })
    }
    return sections
}

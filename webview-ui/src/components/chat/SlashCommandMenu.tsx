import React, { useCallback, useEffect, useRef } from "react"
import ScreenReaderAnnounce from "@/components/common/ScreenReaderAnnounce"
import { useMenuAnnouncement } from "@/hooks/useMenuAnnouncement"
import { type UiMessageKey } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import type { SlashMenuEntry, SlashMenuSection } from "@/utils/slash-commands"

interface SlashCommandMenuProps {
    onSelect: (entry: SlashMenuEntry) => void
    selectedIndex: number
    setSelectedIndex: (index: number) => void
    onMouseDown: () => void
    /**
     * The rows to show, already grouped by section. Keyboard navigation indexes
     * the same list, so a row's position here is its selection index.
     */
    entries: SlashMenuEntry[]
}

interface SectionStyle {
    readonly titleKey: Extract<UiMessageKey, `chatRows.menu.slash.title.${string}`>
    readonly typeLabelKey: Extract<UiMessageKey, `chatRows.menu.slash.badge.${string}`>
    readonly badgeClass: string
    readonly badgeColor: string
}

/** Header, badge text and badge color per section. */
const SECTION_STYLES: Readonly<Record<SlashMenuSection, SectionStyle>> = {
    default: {
        titleKey: "chatRows.menu.slash.title.default",
        typeLabelKey: "chatRows.menu.slash.badge.command",
        badgeClass: "bg-(--vscode-textLink-foreground)/15",
        badgeColor: "var(--vscode-textLink-foreground)",
    },
    workflow: {
        titleKey: "chatRows.menu.slash.title.workflow",
        typeLabelKey: "chatRows.menu.slash.badge.workflow",
        badgeClass: "bg-(--vscode-terminal-ansiGreen)/15",
        badgeColor: "var(--vscode-terminal-ansiGreen)",
    },
    skill: {
        titleKey: "chatRows.menu.slash.title.skill",
        typeLabelKey: "chatRows.menu.slash.badge.skill",
        badgeClass: "bg-(--vscode-terminal-ansiYellow)/15",
        badgeColor: "var(--vscode-terminal-ansiYellow)",
    },
    mcp: {
        titleKey: "chatRows.menu.slash.title.mcp",
        typeLabelKey: "chatRows.menu.slash.badge.mcp",
        badgeClass: "bg-(--vscode-terminal-ansiMagenta)/15",
        badgeColor: "var(--vscode-terminal-ansiMagenta)",
    },
}

const SlashCommandMenu: React.FC<SlashCommandMenuProps> = ({
    onSelect,
    selectedIndex,
    setSelectedIndex,
    onMouseDown,
    entries,
}) => {
    const { t } = useUiTranslation()
    const menuRef = useRef<HTMLDivElement>(null)

    // Screen reader announcements
    const getCommandLabel = useCallback((entry: SlashMenuEntry) => {
        const description = entry.command.description ? `, ${entry.command.description}` : ""
        return `${entry.command.name}${description}`
    }, [])

    const { announcement } = useMenuAnnouncement({
        items: entries,
        selectedIndex,
        getItemLabel: getCommandLabel,
    })

    useEffect(() => {
        if (menuRef.current) {
            const selectedElement = menuRef.current.querySelector(`#slash-command-menu-item-${selectedIndex}`) as HTMLElement
            if (selectedElement) {
                const menuRect = menuRef.current.getBoundingClientRect()
                const selectedRect = selectedElement.getBoundingClientRect()

                if (selectedRect.bottom > menuRect.bottom) {
                    menuRef.current.scrollTop += selectedRect.bottom - menuRect.bottom
                } else if (selectedRect.top < menuRect.top) {
                    menuRef.current.scrollTop -= menuRect.top - selectedRect.top
                }
            }
        }
    }, [selectedIndex])

    const renderEntry = (entry: SlashMenuEntry, itemIndex: number) => {
        const { command } = entry
        const style = SECTION_STYLES[entry.section]
        const selected = itemIndex === selectedIndex
        const startsSection = itemIndex === 0 || entries[itemIndex - 1].section !== entry.section
        return (
            <React.Fragment key={entry.trigger}>
                {startsSection && (
                    <div
                        className="text-xs text-(--vscode-descriptionForeground) px-3 py-1 font-bold border-b border-(--vscode-editorGroup-border)"
                        role="presentation">
                        {t(style.titleKey)}
                    </div>
                )}
                <div
                    aria-selected={selected}
                    className="slash-command-menu-item py-2 px-3 cursor-pointer flex items-center border-b border-editor-group-border"
                    id={`slash-command-menu-item-${itemIndex}`}
                    onClick={() => onSelect(entry)}
                    onMouseEnter={() => setSelectedIndex(itemIndex)}
                    role="option">
                    <div className="flex-1 min-w-0">
                        <div className="font-bold whitespace-nowrap overflow-hidden text-ellipsis">
                            <span className="ph-no-capture">{command.name}</span>
                        </div>
                        {command.description && (
                            <div className={`text-[0.85em] truncate ${selected ? "text-inherit" : "text-description"}`}>
                                <span className="ph-no-capture">{command.description}</span>
                            </div>
                        )}
                    </div>
                    <span
                        className={`text-[0.8em] font-bold shrink-0 ml-2 px-1.5 py-0.5 rounded-full leading-normal ${style.badgeClass}`}
                        style={selected ? { backgroundColor: "transparent", color: "inherit" } : { color: style.badgeColor }}>
                        {t(style.typeLabelKey)}
                    </span>
                </div>
            </React.Fragment>
        )
    }

    return (
        <div
            className="absolute inset-x-0 bottom-full z-1000 mb-1.5"
            data-testid="slash-commands-menu"
            onMouseDown={(event) => {
                event.preventDefault()
                onMouseDown()
            }}>
            <ScreenReaderAnnounce message={announcement} />
            <div
                aria-activedescendant={entries.length > 0 ? `slash-command-menu-item-${selectedIndex}` : undefined}
                aria-label={t("chatRows.menu.slash.label")}
                className="bg-(--vscode-dropdown-background) border border-(--vscode-editorGroup-border) rounded-chat shadow-[0_4px_10px_rgba(0,0,0,0.25)] flex flex-col overflow-y-auto"
                ref={menuRef}
                role="listbox"
                style={{ maxHeight: "min(200px, calc(50vh))", overscrollBehavior: "contain" }}
                tabIndex={0}>
                {entries.length > 0 ? (
                    entries.map(renderEntry)
                ) : (
                    <div aria-selected="false" className="py-2 px-3 cursor-default flex flex-col" role="option">
                        <div className="text-[0.85em] text-(--vscode-descriptionForeground)">
                            {t("chatRows.menu.slash.empty")}
                        </div>
                    </div>
                )}
            </div>
        </div>
    )
}

export default SlashCommandMenu

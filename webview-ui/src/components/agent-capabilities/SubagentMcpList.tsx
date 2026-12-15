import { ChevronRight } from "lucide-react"
import { type ReactNode, useId, useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"

export interface McpChoiceGroup {
    server: string
    label: string
    available: boolean
    count: number
    total: number
    state: "none" | "partial" | "all"
    disabled: boolean
    select: (checked: boolean) => void
    details: ReactNode
}

function McpConfigRow({ group }: { group: McpChoiceGroup }) {
    const id = useId()
    const { t } = useUiTranslation()
    const [expanded, setExpanded] = useState(false)

    return (
        <li className="rounded-sm bg-code-block-background">
            <div className="flex min-w-0 items-center gap-2 px-2.5">
                <input
                    aria-describedby={`${id}-status`}
                    aria-label={t("capabilities.subagent.mcpGroupToggle", { name: group.label })}
                    checked={group.state === "all"}
                    className="size-3.5 shrink-0 enabled:cursor-pointer"
                    disabled={group.disabled}
                    onChange={(event) => group.select(event.target.checked)}
                    ref={(input) => {
                        if (input) input.indeterminate = group.state === "partial"
                    }}
                    type="checkbox"
                />
                <button
                    aria-controls={`${id}-details`}
                    aria-expanded={expanded}
                    aria-label={t("capabilities.subagent.mcpGroupDisclosure", { name: group.label, expanded })}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm border-0 bg-transparent px-1 py-2.5 text-left text-foreground hover:bg-toolbar-hover focus-visible:outline focus-visible:outline-[color:var(--vscode-focusBorder)]"
                    onClick={() => setExpanded(!expanded)}
                    type="button">
                    <span className="min-w-0 flex-1 break-all text-xs font-medium">{group.label}</span>
                    <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-description tabular-nums">
                        <span className="sr-only" id={`${id}-status`}>
                            {t("capabilities.subagent.mcpGroupStatus", {
                                available: group.available,
                                count: group.count,
                                total: group.total,
                            })}
                        </span>
                        <span aria-hidden="true">
                            {group.count}/{group.total}
                        </span>
                        <span
                            aria-hidden="true"
                            className={`size-1.5 rounded-full ${group.available ? "bg-success" : "bg-error"}`}
                        />
                    </span>
                    <ChevronRight aria-hidden="true" className={`shrink-0 ${expanded ? "rotate-90" : ""}`} size={13} />
                </button>
            </div>
            <div className="mx-2.5 border-t border-editor-group-border py-1" hidden={!expanded} id={`${id}-details`}>
                {group.details}
            </div>
        </li>
    )
}

/** Disclosure stays local; the editor owns tool and resource selection. */
export function SubagentMcpList({ groups }: { groups: McpChoiceGroup[] }) {
    return (
        <ul className="m-0 list-none space-y-1.5 p-0 accent-[var(--vscode-button-hoverBackground,var(--vscode-button-background))]">
            {groups.map((group) => (
                <McpConfigRow group={group} key={group.server} />
            ))}
        </ul>
    )
}

import { ChevronRight } from "lucide-react"
import { type ReactNode, useId, useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { SubagentCapabilityGroup, SubagentCapabilityList } from "./SubagentCapabilityList"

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
        <SubagentCapabilityGroup
            collapsed={!expanded}
            detailsId={`${id}-details`}
            heading={
                <>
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
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm border-0 bg-transparent px-1 py-2.5 text-left text-foreground hover:bg-foreground/5 focus-visible:outline focus-visible:outline-[color:var(--vscode-focusBorder)]"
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
                </>
            }>
            {group.details}
        </SubagentCapabilityGroup>
    )
}

/** Disclosure stays local; the editor owns tool and resource selection. */
export function SubagentMcpList({ groups }: { groups: McpChoiceGroup[] }) {
    return (
        <SubagentCapabilityList>
            {groups.map((group) => (
                <McpConfigRow group={group} key={group.server} />
            ))}
        </SubagentCapabilityList>
    )
}

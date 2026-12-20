import { Popover, PopoverTrigger } from "@components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@components/ui/tooltip"
import { OPENAI_SERVICE_TIER_OPTIONS, type OpenAiServiceTier } from "@shared/storage/types"
import { CheckIcon } from "lucide-react"
import { useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ComposerMenu, ComposerMenuTitle } from "./ComposerMenu"
import { SERVICE_TIER_ICONS } from "./ServiceTierIcons"

interface TaskServiceTierControlProps {
    onSelect: (tier: OpenAiServiceTier) => void
    value?: OpenAiServiceTier
}

/** Icon-only Task-local OpenAI service-tier control with a Profile-style popover. */
export function TaskServiceTierControl({ onSelect, value }: TaskServiceTierControlProps) {
    const { t } = useUiTranslation()
    const [open, setOpen] = useState(false)
    const ServiceTierIcon = SERVICE_TIER_ICONS[value ?? "auto"]
    const serviceTierLabel = value ? t(`chatInput.tier.${value}`) : t("chatInput.tier.none")

    const selectTier = (tier: OpenAiServiceTier) => {
        setOpen(false)
        onSelect(tier)
    }

    return (
        <Popover onOpenChange={setOpen} open={open}>
            <Tooltip>
                {!open && <TooltipContent side="top">{t("chatInput.tier.tooltip", { tier: serviceTierLabel })}</TooltipContent>}
                <TooltipTrigger asChild>
                    <div
                        className="flex size-[18.5px] shrink-0 items-center justify-center text-[12.5px] leading-none"
                        data-chat-input-slot="service-tier">
                        <PopoverTrigger asChild>
                            <button
                                aria-label={t("chatInput.tier.control")}
                                className="chat-input-control-outline inline-flex size-[18.5px] shrink-0 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent p-0 text-xs leading-[18px] text-foreground shadow-none transition-colors duration-150 hover:bg-toolbar-hover focus-visible:bg-toolbar-hover"
                                data-icon-only="true"
                                data-service-tier-label={serviceTierLabel}
                                style={{ border: 0, boxShadow: "none" }}
                                type="button">
                                <ServiceTierIcon
                                    aria-hidden="true"
                                    className="text-foreground"
                                    data-service-tier-icon={value ?? "auto"}
                                    data-testid="task-service-tier-icon"
                                    style={{ height: "15px", width: "15px" }}
                                />
                            </button>
                        </PopoverTrigger>
                    </div>
                </TooltipTrigger>
            </Tooltip>

            <ComposerMenu aria-label={t("chatInput.tier.options")} className="min-w-56" role="listbox">
                <ComposerMenuTitle>{t("chatInput.tier.title")}</ComposerMenuTitle>
                {OPENAI_SERVICE_TIER_OPTIONS.map((tier) => {
                    const selected = value === tier
                    const OptionIcon = SERVICE_TIER_ICONS[tier]
                    return (
                        <div
                            aria-selected={selected}
                            className="composer-option flex cursor-pointer items-center border-b border-dropdown-border px-3 py-2 text-xs leading-none transition-colors last:border-0"
                            key={tier}
                            onClick={() => selectTier(tier)}
                            onKeyDown={(event) => {
                                if (event.key === "Enter" || event.key === " ") selectTier(tier)
                            }}
                            role="option"
                            tabIndex={0}
                            title={t(`chatInput.tier.description.${tier}`)}>
                            <span
                                className="mr-2 flex size-4 shrink-0 items-center justify-center text-xs leading-none"
                                data-service-tier-option-icon={tier}>
                                <OptionIcon aria-hidden="true" className="size-3 text-foreground" />
                            </span>
                            <span className="min-w-0 flex-1 truncate" data-service-tier-option-label={tier}>
                                {t(`chatInput.tier.${tier}`)}
                            </span>
                            <span
                                className="ml-2 flex size-4 shrink-0 items-center justify-center rounded-full"
                                data-profile-style-selection="true"
                                style={{
                                    border: selected
                                        ? "1px solid var(--vscode-button-background)"
                                        : "1px solid var(--vscode-descriptionForeground)",
                                    background: selected ? "var(--vscode-button-background)" : "transparent",
                                }}>
                                {selected && <CheckIcon aria-hidden="true" color="var(--vscode-button-foreground)" size={10} />}
                            </span>
                        </div>
                    )
                })}
            </ComposerMenu>
        </Popover>
    )
}

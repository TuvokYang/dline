import { ChevronDownIcon, type LucideIcon } from "lucide-react"
import { forwardRef, type ReactNode } from "react"
import { PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

interface MenuButtonProps {
    icon: LucideIcon
    label: string
    text: string
    heading: string
    children: ReactNode
    open: boolean
    testId?: string
    /** The approval panel owns its trigger; location menus use their enclosing Popover. */
    onToggle?: () => void
}

export const ComposerMenuButton = forwardRef<HTMLButtonElement, MenuButtonProps>(function ComposerMenuButton(
    { icon: Icon, label, text, heading, children, open, testId, onToggle },
    ref,
) {
    const Trigger = onToggle ? "button" : PopoverTrigger
    return (
        <Tooltip>
            {!open && (
                <TooltipContent contentClassName="flex min-w-0 flex-col gap-1" contentTag="div" side="top">
                    <div className="font-medium text-foreground">{heading}</div>
                    <div className="flex min-w-0 flex-col gap-0.5 pl-3 wrap-anywhere">{children}</div>
                </TooltipContent>
            )}
            <TooltipTrigger asChild>
                <Trigger
                    aria-expanded={open}
                    aria-label={label}
                    className={cn(
                        "chat-input-control-outline inline-flex h-7 min-w-0 cursor-pointer items-center gap-1.5 rounded-sm border-0 bg-transparent px-1 py-0 text-left text-sm font-medium leading-[18px] text-foreground shadow-none hover:bg-toolbar-hover focus-visible:bg-toolbar-hover",
                        onToggle && "shrink-0",
                    )}
                    data-testid={testId}
                    onClick={onToggle}
                    ref={ref}
                    type="button">
                    <Icon aria-hidden="true" className="size-[15px] shrink-0 text-description" />
                    <span className="min-w-0 truncate">{text}</span>
                    <ChevronDownIcon
                        aria-hidden="true"
                        className="size-[13px] shrink-0 text-description transition-transform duration-150 ease-out motion-reduce:transition-none"
                        style={{ transform: open ? "rotate(180deg)" : "rotate(0deg)" }}
                    />
                </Trigger>
            </TooltipTrigger>
        </Tooltip>
    )
})

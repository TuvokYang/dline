import { ChevronRightIcon } from "lucide-react"
import { type ReactNode, useId, useState } from "react"
import { cn } from "@/lib/utils"

interface PreviewHeaderProps {
    title: ReactNode
    summary?: string
    icon: ReactNode
    actions?: ReactNode
    expansion?: { expanded: boolean; onToggle: () => void }
    toggleLabel?: string
    headerTestId?: string
    controls?: string
}

/** A summary may keep a scrollable preview visible even when its full body is folded. */
export function PreviewHeader({
    title,
    summary,
    icon,
    actions,
    expansion,
    toggleLabel,
    headerTestId,
    controls,
}: PreviewHeaderProps) {
    return (
        <div
            className={cn(
                "flex min-h-7 min-w-0 shrink-0 items-center gap-1.5 px-1.5 text-sm",
                expansion?.expanded ? "bg-foreground/15" : expansion && "hover:bg-toolbar-hover",
            )}>
            <button
                aria-controls={controls}
                aria-expanded={expansion?.expanded}
                aria-label={toggleLabel}
                className="flex min-h-7 min-w-0 flex-1 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left font-medium text-foreground focus-visible:-outline-offset-2 disabled:cursor-default"
                data-testid={headerTestId}
                disabled={!expansion}
                onClick={expansion?.onToggle}
                type="button">
                <span className="flex shrink-0 items-center gap-1 p-0.5 text-description">
                    {expansion && (
                        <ChevronRightIcon aria-hidden="true" className={cn("size-3.5", expansion.expanded && "rotate-90")} />
                    )}
                    {icon}
                </span>
                <span className="min-w-0 wrap-anywhere">{title}</span>
                {summary && !expansion?.expanded && (
                    <span className="ph-no-capture min-w-0 flex-1 truncate font-normal text-description">{summary}</span>
                )}
            </button>
            {actions}
        </div>
    )
}

interface PreviewDisclosureProps extends Omit<PreviewHeaderProps, "controls"> {
    children?: ReactNode
    bodyClassName?: string
    testId?: string
}

/** Keep form state and scroll position when the user folds a draft or an approval. */
export function PreviewDisclosure({ children, expansion, bodyClassName, testId, ...header }: PreviewDisclosureProps) {
    const id = useId()
    const [open, setOpen] = useState(true)
    const expanded = expansion?.expanded ?? open
    const hasBody = Boolean(expansion || children)
    const toggle = expansion?.onToggle ?? (() => setOpen((value) => !value))

    return (
        <section
            className="preview-disclosure flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg text-foreground"
            data-testid={testId}>
            <PreviewHeader
                {...header}
                controls={hasBody ? id : undefined}
                expansion={hasBody ? { expanded, onToggle: toggle } : undefined}
            />
            {hasBody && (
                <div className={cn("min-w-0 bg-foreground/5 wrap-anywhere", bodyClassName)} hidden={!expanded} id={id}>
                    {children}
                </div>
            )}
        </section>
    )
}

import { GitMerge } from "lucide-react"
import { type ButtonHTMLAttributes, forwardRef } from "react"
import { cn } from "@/lib/utils"

interface MergeActionButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
    /** Accessible name and tooltip label, for example "Merge into dev". */
    label: string
}

/**
 * Compact merge action shared by the worktree menu and the worktrees list.
 * The success accent stays on the glyph alone: the resting surface is
 * transparent and hover is a subtle neutral tint instead of a dark box.
 */
const MergeActionButton = forwardRef<HTMLButtonElement, MergeActionButtonProps>(function MergeActionButton(
    { label, className, ...props },
    ref,
) {
    return (
        <button
            aria-label={label}
            className={cn(
                "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent p-0 text-[color:var(--vscode-testing-iconPassed)] hover:bg-foreground/10 focus-visible:outline-solid focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-current disabled:cursor-default disabled:opacity-50",
                className,
            )}
            ref={ref}
            type="button"
            {...props}>
            <GitMerge aria-hidden="true" className="size-3.5" />
        </button>
    )
})

export default MergeActionButton

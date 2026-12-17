import MarkdownBlock from "@/components/common/MarkdownBlock"
import { cn } from "@/lib/utils"

export type UserInputMarkdownVariant = "direct" | "queued-history" | "queued-pending" | "steering-pending"

const BODY_CLASS: Record<UserInputMarkdownVariant, string> = {
    direct: "max-h-[min(30vh,320px)]",
    "queued-history": "max-h-[min(30vh,320px)]",
    "queued-pending": "max-h-[min(20vh,180px)] [scrollbar-gutter:stable]",
    "steering-pending": "ml-auto w-fit max-w-full max-h-[min(20vh,180px)] text-left",
}

interface UserInputMarkdownBodyProps {
    markdown?: string
    variant: UserInputMarkdownVariant
    testId: string
    /** The Markdown was built from submitted facts; see `MarkdownBlock`'s prop of the same name. */
    submittedEntities?: boolean
}

/** Shared Markdown body with a bounded, non-propagating vertical scroll surface. */
export function UserInputMarkdownBody({ markdown, variant, testId, submittedEntities }: UserInputMarkdownBodyProps) {
    return (
        <div
            className={cn(
                // No overscroll-contain: Chromium applies it to a body that does not
                // overflow, which swallows wheel gestures over short messages instead of
                // chaining them to the chat list. Wheel ownership is decided in JS.
                "wrap-anywhere overflow-x-hidden overflow-y-auto [&_p:last-child]:mb-0",
                BODY_CLASS[variant],
            )}
            data-testid={testId}>
            <MarkdownBlock markdown={markdown} submittedEntities={submittedEntities} />
        </div>
    )
}

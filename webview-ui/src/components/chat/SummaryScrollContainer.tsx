import type { ReactNode } from "react"

interface SummaryScrollContainerProps {
    children: ReactNode
    className?: string
    maxHeight?: string
}

/** Keep long automatic and manual summaries inside a viewport-bounded scroll region. */
export function SummaryScrollContainer({ children, className, maxHeight = "60vh" }: SummaryScrollContainerProps) {
    return (
        <div
            className={`summary-scroll overflow-y-auto pr-1 ${className ?? ""}`.trim()}
            data-testid="summary-scroll-container"
            style={{ maxHeight, overflowY: "auto" }}>
            {children}
        </div>
    )
}

import { type ReactNode, useLayoutEffect, useRef } from "react"
import { cn } from "@/lib/utils"

/**
 * Reserve the actual wrapped heading, controls, gaps and footer before splitting the
 * remaining card budget. Only the request is capped: a short request leaves the
 * rest to the result, and two short panes never stretch to fill the viewport.
 */
export function ToolBody({ children, className, testId }: { children: ReactNode; className?: string; testId?: string }) {
    const ref = useRef<HTMLDivElement>(null)
    useLayoutEffect(() => {
        const body = ref.current
        const card = body?.closest<HTMLElement>(".chat-output-stack")
        if (!body || !card) return

        const measure = () => {
            const request = body.querySelector<HTMLElement>(":scope > .tool-request")
            if (!request) return
            const height = card.getBoundingClientRect().height
            if (!height) return
            let fixed = height - request.getBoundingClientRect().height
            for (const result of body.querySelectorAll(":scope > .tool-result")) {
                const content = result.querySelector(".tool-result-content") ?? result
                fixed -= content.getBoundingClientRect().height
            }
            // Leave the container-relative ceiling in CSS so resizing the composer
            // updates the limit even when neither pane currently fills its budget.
            const value = `${Math.max(0, Math.ceil(fixed))}px`
            if (body.style.getPropertyValue("--tool-reserved") !== value) body.style.setProperty("--tool-reserved", value)
        }
        const resize = new ResizeObserver(measure)
        const observe = () => {
            resize.disconnect()
            resize.observe(card)
            resize.observe(body)
            for (const child of body.children) resize.observe(child)
            for (const content of body.querySelectorAll(".tool-result-content")) resize.observe(content)
            measure()
        }
        // A nested disclosure can replace a pane without rendering the card again.
        const changes = new MutationObserver(observe)
        changes.observe(body, { childList: true })
        observe()
        return () => {
            changes.disconnect()
            resize.disconnect()
        }
    }, [])
    return (
        <div className={cn("tool-body flex min-h-0 min-w-0 flex-col overflow-y-auto", className)} data-testid={testId} ref={ref}>
            {children}
        </div>
    )
}

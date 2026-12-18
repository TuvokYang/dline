import { type ReactNode, useLayoutEffect, useRef } from "react"
import { cn } from "@/lib/utils"

interface ToolBodyProps {
    children: ReactNode
    className?: string
    testId?: string
    command?: boolean
}

// A constrained result's height excludes overflowing controls. Measure the log
// and directory at their natural height instead, independent of the text panes.
function measureCommand(card: HTMLElement, body: HTMLElement) {
    const top = body.getBoundingClientRect().top - card.getBoundingClientRect().top + card.scrollTop
    const controls = body.querySelectorAll(":scope > :not(.tool-request, .tool-result), .command-log")
    let fixed = top
    for (const control of controls) fixed += control.getBoundingClientRect().height
    const limit = Number.parseFloat(getComputedStyle(card).maxHeight)
    // Budget a line and a disclosure per pane, independent of the extra space
    // used to round the last line or the handles hidden in single-scroll mode.
    let minimum = 0
    for (const pane of body.querySelectorAll<HTMLElement>(".terminal-lines")) {
        const line = Number.parseFloat(getComputedStyle(pane).lineHeight)
        minimum += 2 * (line + pane.clientTop)
    }
    body.toggleAttribute("data-single-scroll", limit - fixed < minimum)
    return fixed
}

/**
 * Reserve the actual wrapped heading, controls, gaps and footer before splitting the
 * remaining card budget. Only the request is capped: a short request leaves the
 * rest to the result, and two short panes never stretch to fill the viewport.
 */
export function ToolBody({ children, className, testId, command }: ToolBodyProps) {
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
            let fixed = command ? measureCommand(card, body) : height - request.getBoundingClientRect().height
            if (!command) {
                for (const result of body.querySelectorAll(":scope > .tool-result")) {
                    const content = result.querySelector(".tool-result-content") ?? result
                    fixed -= content.getBoundingClientRect().height
                }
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
            for (const content of body.querySelectorAll(".tool-result-content, .command-log")) resize.observe(content)
            measure()
        }
        // A nested disclosure can replace a pane without rendering the card again.
        const changes = new MutationObserver(observe)
        changes.observe(body, { childList: true })
        if (command) {
            const result = body.querySelector(".command-result")
            if (result) changes.observe(result, { childList: true })
        }
        observe()
        return () => {
            changes.disconnect()
            resize.disconnect()
        }
    }, [command])
    return (
        <div
            className={cn("tool-body flex min-h-0 min-w-0 flex-col", command ? "command-panes" : "overflow-y-auto", className)}
            data-testid={testId}
            ref={ref}>
            {children}
        </div>
    )
}

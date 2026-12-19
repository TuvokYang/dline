import { useCallback, useLayoutEffect, useRef, useState } from "react"

/** Reserve any partial line outside the scrollport without changing its flex allocation. */
function fitLines(pane: HTMLElement) {
    const style = getComputedStyle(pane)
    const line = Number.parseFloat(style.lineHeight)
    const inset = Number.parseFloat(style.borderTopWidth)
    // At fractional zoom, offsetHeight - 2 * clientTop can lose a pixel and
    // turn a fitting pane into an overflowing one on every other resize.
    const reserved = Math.round(Number.parseFloat(style.borderBottomWidth) - inset)
    const available = pane.clientHeight + reserved
    const spare = available >= line && pane.scrollHeight > available ? available % line : 0
    const bottom = spare ? `${inset + spare}px` : ""
    if (pane.style.borderBottomWidth !== bottom) pane.style.borderBottomWidth = bottom
}

interface PaneOptions {
    anchor: "start" | "tail"
    expanded?: boolean
    visible?: boolean
}

/** Commands open at the top. Output follows the tail only while the reader stays there. */
export function useOutputPages(output: string, { anchor, expanded, visible }: PaneOptions) {
    const ref = useRef<HTMLDivElement>(null)
    const following = useRef(anchor === "tail")
    const [overflow, setOverflow] = useState(false)
    const measure = useCallback(() => {
        const el = ref.current
        if (!el) return
        following.current = anchor === "tail" && el.scrollTop + el.clientHeight >= el.scrollHeight - 1
        setOverflow(el.scrollHeight > el.clientHeight + 1)
    }, [anchor])

    useLayoutEffect(() => {
        const el = ref.current
        if (!el) return
        // Let the browser handle wheel, touch, selection, scrollbar and keyboard input.
        // Snap only at rest, using the same line grid for soft wraps and explicit newlines.
        const snap = () => {
            const line = Number.parseFloat(getComputedStyle(el).lineHeight)
            if (!line || el.scrollTop + el.clientHeight >= el.scrollHeight - 1) return
            const target = Math.round(el.scrollTop / line) * line
            if (Math.abs(target - el.scrollTop) >= 1) el.scrollTop = target
        }
        const sync = () => {
            fitLines(el)
            if (following.current) el.scrollTop = el.scrollHeight
            measure()
        }
        sync()
        el.addEventListener("scrollend", snap)
        const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(sync)
        observer?.observe(el, { box: "border-box" })
        if (el.firstElementChild) observer?.observe(el.firstElementChild)
        return () => {
            el.removeEventListener("scrollend", snap)
            observer?.disconnect()
        }
    }, [output, expanded, visible, measure])

    return { ref, measure, overflow }
}

import { useCallback, useLayoutEffect, useRef, useState } from "react"

/** Keep native paging stable while streaming: follow the tail only while the reader stays there. */
export function useOutputPages(output: string, expanded: boolean, visible: boolean) {
    const ref = useRef<HTMLDivElement>(null)
    const following = useRef(true)
    const [overflow, setOverflow] = useState(false)
    const measure = useCallback(() => {
        const el = ref.current
        if (!el) return
        following.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 1
        setOverflow(el.scrollHeight > el.clientHeight + 1)
    }, [])

    useLayoutEffect(() => {
        const el = ref.current
        if (!el) return
        const sync = () => {
            if (following.current) el.scrollTop = el.scrollHeight
            measure()
        }
        sync()
        if (typeof ResizeObserver === "undefined") return
        const observer = new ResizeObserver(sync)
        observer.observe(el)
        if (el.firstElementChild) observer.observe(el.firstElementChild)
        return () => observer.disconnect()
    }, [output, expanded, visible, measure])

    return { ref, measure, overflow }
}

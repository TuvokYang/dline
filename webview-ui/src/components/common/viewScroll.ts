import type { WheelEvent } from "react"

/**
 * The fixed gutters hit the primary scroller, so its normal wheel listeners still
 * see browsing intent. They lie outside its scrollport: only there do we need to
 * apply the delta ourselves. Inside, leave native scrolling and nested panels alone.
 */
function scrollGutter(event: WheelEvent<HTMLElement>): void {
    const { currentTarget, target, clientX, deltaY, deltaMode } = event
    if (target !== currentTarget || !deltaY || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return
    const { left, right } = currentTarget.getBoundingClientRect()
    if (clientX >= left && clientX < right) return

    let distance = deltaY
    if (deltaMode === WheelEvent.DOM_DELTA_PAGE) distance *= currentTarget.clientHeight
    if (deltaMode === WheelEvent.DOM_DELTA_LINE) distance *= Number.parseFloat(getComputedStyle(currentTarget).lineHeight) || 16
    currentTarget.scrollTop += distance
}

/** Attach to one primary scrollport per visible view column. */
export const viewScroll = { "data-view-scroll": true, onWheel: scrollGutter } as const

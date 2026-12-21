import type { Empty } from "@shared/proto/dline/common"
import type { NoticeTarget } from "@shared/proto/dline/host"

type Reveal = (target: NoticeTarget) => Promise<void>
let reveal: Reveal | undefined

export function registerNoticeFocus(handler: Reveal) {
    if (reveal) throw new Error("Notification focus already registered")
    reveal = handler
    return {
        dispose() {
            if (reveal === handler) reveal = undefined
        },
    }
}

export async function focusNotice(target: NoticeTarget): Promise<Empty> {
    if (!reveal || !target.taskId) throw new Error("Notification focus unavailable")
    await reveal(target)
    return {}
}

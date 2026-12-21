import { TaskNoticeRequest_Action as Action, type TaskNotice, type TaskNoticeRequest } from "@shared/proto/dline/ui"
import { DesktopReviews } from "../../DesktopReviews"
import type { NoticeWorker } from "../../NoticeWorker"

// Bind exactly one local desktop service per extension host.
let service: DesktopReviews | undefined

export function registerDesktopNotices(worker: NoticeWorker, language: () => string, platform: NodeJS.Platform) {
    if (service) throw new Error("Desktop notifications already registered")
    const host = new DesktopReviews(language, worker.send, platform)
    service = host
    worker.start()
    return {
        dispose() {
            if (service !== host) return
            service = undefined
            host.dispose()
            worker.dispose()
        },
    }
}

export function desktopNotices(): DesktopReviews | undefined {
    return service
}

export async function showDesktopNotice(notice: TaskNotice): Promise<TaskNoticeRequest> {
    if (!service) return { id: notice.id, action: Action.UNAVAILABLE }
    return service.showDesktopNotice(notice)
}

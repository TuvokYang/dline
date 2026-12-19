import type { TaskNoticeRequest, TaskNoticeResult } from "@shared/proto/dline/ui"
import { HostProvider } from "@/hosts/host-provider"
import type { Controller } from ".."

export async function actOnTaskNotice(controller: Controller, request: TaskNoticeRequest): Promise<TaskNoticeResult> {
    const notices = HostProvider.get().taskNotices
    if (!notices || !controller.isUiAttached()) return { accepted: false, result: "stale_interaction" }
    return notices.act(controller, request)
}

import type { EmptyRequest } from "@shared/proto/dline/common"
import type { TaskNotice } from "@shared/proto/dline/ui"
import { HostProvider } from "@/hosts/host-provider"
import type { Controller } from ".."
import { getRequestRegistry, type StreamingResponseHandler } from "../grpc-handler"

export async function subscribeToTaskNotices(
    controller: Controller,
    _request: EmptyRequest,
    stream: StreamingResponseHandler<TaskNotice>,
    requestId?: string,
): Promise<void> {
    const notices = HostProvider.get().taskNotices
    if (!notices || !requestId || !controller.isUiAttached()) return
    const unsubscribe = notices.subscribe(controller, (notice) => stream(notice, false))
    getRequestRegistry().registerRequest(requestId, unsubscribe, { type: "task_notices" }, stream)
}

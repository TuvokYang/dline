import type { TodoList } from "@core/storage/activities/TodoRecords"
import { type GetTodoPageRequest, GetTodoPageResponse, TodoPageList } from "@shared/proto/dline/task"
import type { Controller } from ".."
import { TodoPageSource } from "./TodoPageSource"

function encodeList(list: TodoList) {
    return TodoPageList.create({
        listId: list.listId,
        revision: list.revision,
        markdown: list.markdown,
        items: list.items,
        current: list.current ?? undefined,
        startedAt: list.startedAt,
        endedAt: list.endedAt,
        elapsedMs: list.elapsedMs,
    })
}

export async function getTodoPage(controller: Controller, request: GetTodoPageRequest): Promise<GetTodoPageResponse> {
    const { page, readAt, readOnly } = await new TodoPageSource(controller).read(request)
    return GetTodoPageResponse.create({
        taskId: request.taskId,
        taskInstanceId: request.taskInstanceId,
        readId: request.readId,
        readAt,
        readOnly,
        current: page.current && encodeList(page.current),
        history: page.history.map(encodeList),
        next: page.next,
    })
}

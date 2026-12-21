import { GetTodoPageRequest, type GetTodoPageResponse } from "@shared/proto/dline/task"
import { useCallback, useEffect, useRef, useState } from "react"
import { TaskServiceClient } from "@/services/grpc-client"

interface PageState {
    key: string
    data?: GetTodoPageResponse
    loading: boolean
    failed?: boolean
}

/** The generated unary transport cannot recall a sent request. Retire its delivery on close or change. */
export function useTodoPage(open: boolean, taskId?: string, taskInstanceId?: string, revision?: number) {
    const opening = open && taskId && taskInstanceId ? JSON.stringify([taskId, taskInstanceId]) : undefined
    const key = JSON.stringify([opening, revision])
    const [state, setState] = useState<PageState>()
    const previous = useRef<string>()
    const pending = useRef<AbortController>()
    const load = useCallback(
        (active: boolean, before?: number) => {
            if (!taskId || !taskInstanceId || revision === undefined) return
            pending.current?.abort()
            const request = new AbortController()
            pending.current = request
            const readId = crypto.randomUUID()
            setState((old) => ({ key, loading: true, data: old?.key === key ? old.data : undefined }))
            void TaskServiceClient.getTodoPage(
                GetTodoPageRequest.create({ taskId, taskInstanceId, readId, revision, before, active }),
            )
                .then((response) => {
                    if (request.signal.aborted) return
                    if (
                        response.taskId !== taskId ||
                        response.taskInstanceId !== taskInstanceId ||
                        response.readId !== readId ||
                        response.current?.revision !== revision
                    )
                        throw new Error("Stale checklist page")
                    setState((old) => {
                        const prior = before !== undefined && old?.key === key ? (old.data?.history ?? []) : []
                        return { key, loading: false, data: { ...response, history: [...prior, ...response.history] } }
                    })
                })
                .catch(() => {
                    if (!request.signal.aborted)
                        setState((old) => ({ key, data: old?.key === key ? old.data : undefined, loading: false, failed: true }))
                })
        },
        [taskId, taskInstanceId, key, revision],
    )

    useEffect(() => {
        if (opening && revision !== undefined) load(previous.current !== opening)
        else setState(undefined)
        previous.current = opening
        return () => pending.current?.abort()
    }, [opening, revision, load])

    const page = state?.key === key ? state : undefined
    return { ...page, more: () => load(true, page?.data?.next) }
}

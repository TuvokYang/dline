import type { TaskFocusRequest, TaskViewState } from "@shared/ExtensionMessage"
import { useCallback, useEffect, useRef } from "react"

/** The task view owns consumption, so switching tabs or receiving another full state cannot replay a click. */
export function useTaskFocus(
    request: TaskFocusRequest | undefined,
    opening: Pick<TaskViewState, "taskId" | "taskInstanceId"> | undefined,
    showChat: () => void,
    hidden: boolean,
) {
    const revealed = useRef<string>()
    const consumed = useRef<string>()
    const current =
        request && request.taskId === opening?.taskId && request.taskInstanceId === opening.taskInstanceId ? request : undefined

    useEffect(() => {
        if (!current || revealed.current === current.requestId) return
        revealed.current = current.requestId
        showChat()
    }, [current, showChat])

    return useCallback(() => {
        if (hidden || !current || consumed.current === current.requestId) return undefined
        consumed.current = current.requestId
        return current.messageTs
    }, [current, hidden])
}

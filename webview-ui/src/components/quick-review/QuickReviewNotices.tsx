import { useEffect, useRef, useState } from "react"
import { UiServiceClient } from "@/services/grpc-client"
import { QuickReview, type ReviewItem } from "./QuickReview"
import { TaskNoticeController } from "./TaskNoticeController"

/** Mounted only by the real App shell, never by presentation previews. */
export function QuickReviewNotices() {
    const [items, setItems] = useState<readonly ReviewItem[]>([])
    const [visible, setVisible] = useState(() => document.visibilityState === "visible")
    const controller = useRef<TaskNoticeController>()

    useEffect(() => {
        let mounted = true
        let owner: TaskNoticeController | undefined
        let unsubscribe: (() => void) | undefined
        const visibilityChanged = () => {
            setVisible(document.visibilityState === "visible")
            owner?.checkExpiry()
        }
        document.addEventListener("visibilitychange", visibilityChanged)
        // Defer the registration past React StrictMode's discarded effect setup.
        // Renders, locale changes and navigation never create another subscription.
        queueMicrotask(() => {
            if (!mounted) return
            owner = new TaskNoticeController(setItems)
            controller.current = owner
            try {
                unsubscribe = UiServiceClient.subscribeToTaskNotices(
                    {},
                    {
                        onResponse: owner.receive,
                        onError: (error) => console.warn("Task notice subscription failed:", error),
                        onComplete: () => {},
                    },
                )
            } catch (error) {
                console.warn("Could not subscribe to task notices:", error)
            }
        })
        return () => {
            mounted = false
            document.removeEventListener("visibilitychange", visibilityChanged)
            controller.current = undefined
            owner?.dispose()
            unsubscribe?.()
        }
    }, [])

    if (!items.length) return null
    return (
        <div
            className="fixed right-2 bottom-2 z-40 max-h-[80vh] w-[min(26rem,calc(100vw-1rem))] overflow-y-auto overscroll-contain"
            hidden={!visible}>
            <QuickReview
                items={items}
                onDismiss={(id) => controller.current?.dismiss(id)}
                onFocusTask={(id) => controller.current?.focus(id)}
                onSubmit={(id, decision) => controller.current?.submit(id, decision)}
            />
        </div>
    )
}

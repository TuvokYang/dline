import { useEffect, useRef, useState } from "react"
import { QuickReview, type ReviewItem } from "./QuickReview"
import { type NoticeClient, TaskNoticeController } from "./TaskNoticeController"

/** The editor subscribes only to banners. Interactive Windows notifications belong to the host. */
export function QuickReviewNotices({ client, desktop = false }: { client: NoticeClient; desktop?: boolean }) {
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
            owner = new TaskNoticeController(client, desktop ? setItems : undefined)
            controller.current = owner
            try {
                unsubscribe = client.subscribeToTaskNotices(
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
    }, [client, desktop])

    if (!desktop || !items.length) return null
    return (
        <div className="w-full max-h-screen overflow-y-auto overscroll-contain" hidden={!visible}>
            <QuickReview
                items={items}
                onDismiss={(id) => controller.current?.dismiss(id)}
                onFocusTask={(id) => controller.current?.focus(id)}
                onSubmit={(id, decision) => controller.current?.submit(id, decision)}
            />
        </div>
    )
}

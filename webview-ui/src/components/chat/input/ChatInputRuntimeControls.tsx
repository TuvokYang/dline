import type { ReactNode } from "react"
import { TaskRuntimeControls } from "./TaskRuntimeControls"

interface ChatInputRuntimeControlsProps {
    profileControl: ReactNode
}

/** Existing Profile entry followed by Task-local runtime controls in the chat input toolbar. */
export function ChatInputRuntimeControls({ profileControl }: ChatInputRuntimeControlsProps) {
    return (
        <>
            {/* Share the toolbar's flex line so names can shrink before fixed actions wrap. */}
            <div
                className="min-w-[18.5px] max-w-max flex-[1_1_3rem] @max-[310px]/composer:flex-none"
                data-chat-input-slot="profile">
                {profileControl}
            </div>
            <TaskRuntimeControls />
        </>
    )
}

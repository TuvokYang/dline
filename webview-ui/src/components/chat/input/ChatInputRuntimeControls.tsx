import type { ReactNode } from "react"
import { TaskRuntimeControls } from "./TaskRuntimeControls"

interface ChatInputRuntimeControlsProps {
    profileControl: ReactNode
}

/** Existing Profile entry followed by Task-local runtime controls in the chat input toolbar. */
export function ChatInputRuntimeControls({ profileControl }: ChatInputRuntimeControlsProps) {
    return (
        <div
            className="flex min-h-[18.5px] min-w-min flex-[0_1_auto] items-center gap-[4px] @max-[310px]/composer:gap-(--compact-control-gap)"
            data-chat-input-runtime-controls>
            <div className="min-w-[18.5px] max-w-full flex-[0_1_auto]" data-chat-input-slot="profile">
                {profileControl}
            </div>
            <TaskRuntimeControls />
        </div>
    )
}

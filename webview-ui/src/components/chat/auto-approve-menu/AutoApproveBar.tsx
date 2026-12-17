import { AnimatePresence } from "framer-motion"
import { ChevronDownIcon, ShieldCheckIcon } from "lucide-react"
import { forwardRef, useRef, useState } from "react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useAutoApproveActions } from "@/hooks/useAutoApproveActions"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ChatUiText } from "../chat-view/components/ChatUiText"
import AutoApproveModal from "./AutoApproveModal"
import type { updateAutoApproveSettings } from "./AutoApproveSettingsAPI"
import { ACTION_METADATA, autoApproveText } from "./constants"

interface AutoApproveBarProps {
    style?: React.CSSProperties
    saveSettings?: typeof updateAutoApproveSettings
}

/** The ref reaches the bar's outer box. */
const AutoApproveBar = forwardRef<HTMLDivElement, AutoApproveBarProps>(({ style, saveSettings }, ref) => {
    const { t } = useUiTranslation()
    const { yoloModeToggled, navigateToSettings } = useExtensionState()
    const { isChecked } = useAutoApproveActions(saveSettings)

    const [isModalVisible, setIsModalVisible] = useState(false)
    const buttonRef = useRef<HTMLButtonElement>(null)

    const handleNavigateToFeatures = (e: React.MouseEvent) => {
        e.preventDefault()
        e.stopPropagation()
        navigateToSettings("features")
    }

    if (yoloModeToggled) {
        return (
            <div className="select-none break-words px-4 py-2.5" ref={ref} style={style}>
                <div className="text-sm mb-1">{t("chatInput.auto.yolo")}</div>
                <div className="text-description text-xs">
                    <ChatUiText
                        slots={{
                            settings: (
                                <button
                                    className="border-0 bg-transparent p-0 text-inherit underline cursor-pointer hover:text-foreground"
                                    onClick={handleNavigateToFeatures}
                                    type="button">
                                    {t("chatInput.auto.disableSettings")}
                                </button>
                            ),
                        }}
                        text={t("chatInput.auto.yoloEnabled", { settings: "{settings}" })}
                    />
                </div>
            </div>
        )
    }

    const actions = ACTION_METADATA.map((action) =>
        action.subAction && isChecked(action.subAction) ? action.subAction : action,
    ).filter(isChecked)
    const summary = actions.map((action) => autoApproveText(action, "short", t)).join(", ") || t("chatInput.auto.none")

    return (
        <div className="@container relative flex min-w-0 select-none" ref={ref} style={style}>
            <Tooltip>
                <TooltipTrigger asChild>
                    <button
                        aria-expanded={isModalVisible}
                        aria-label={t(isModalVisible ? "chatInput.auto.close" : "chatInput.auto.open")}
                        className="group flex min-h-11 w-[30%] min-w-0 shrink-0 cursor-pointer items-center gap-1.5 overflow-hidden rounded-chat border-0 bg-transparent px-2 py-2 text-left text-sm text-description hover:text-foreground aria-expanded:text-foreground focus-visible:outline-1 focus-visible:outline-border @min-[400px]:px-4"
                        onClick={() => setIsModalVisible((visible) => !visible)}
                        ref={buttonRef}
                        type="button">
                        <ShieldCheckIcon aria-hidden="true" className="mr-0.5 size-4 shrink-0" />
                        <span className="hidden min-w-0 truncate text-foreground @min-[360px]:block @min-[520px]:shrink-0">
                            {t("chatInput.auto.title")}
                        </span>
                        <span className="hidden min-w-0 truncate text-description group-hover:text-foreground @min-[520px]:block">
                            {summary}
                        </span>
                        <ChevronDownIcon aria-hidden="true" className="size-4 shrink-0 group-aria-expanded:rotate-180" />
                    </button>
                </TooltipTrigger>
                {!isModalVisible && (
                    <TooltipContent align="start" contentClassName="flex flex-col gap-1" side="top">
                        <strong>{t("chatInput.auto.title")}</strong>
                        {actions.length === 0 ? (
                            <span>{summary}</span>
                        ) : (
                            actions.map((action) => <span key={action.id}>{autoApproveText(action, "label", t)}</span>)
                        )}
                    </TooltipContent>
                )}
            </Tooltip>

            <AnimatePresence>
                {isModalVisible && (
                    <AutoApproveModal buttonRef={buttonRef} saveSettings={saveSettings} setIsVisible={setIsModalVisible} />
                )}
            </AnimatePresence>
        </div>
    )
})

AutoApproveBar.displayName = "AutoApproveBar"

export default AutoApproveBar

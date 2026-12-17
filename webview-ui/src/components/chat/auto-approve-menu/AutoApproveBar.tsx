import { ChevronDownIcon, ShieldCheckIcon } from "lucide-react"
import { forwardRef, useRef, useState } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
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
    const { autoApprovalSettings, yoloModeToggled, navigateToSettings } = useExtensionState()

    const [isModalVisible, setIsModalVisible] = useState(false)
    const buttonRef = useRef<HTMLButtonElement>(null)

    const handleNavigateToFeatures = (e: React.MouseEvent) => {
        e.preventDefault()
        e.stopPropagation()
        navigateToSettings("features")
    }

    const getEnabledActionsText = () => {
        const baseClasses = "truncate text-description group-hover:text-foreground"
        const enabledActionsNames = Object.keys(autoApprovalSettings.actions).filter(
            (key) => autoApprovalSettings.actions[key as keyof typeof autoApprovalSettings.actions],
        )
        const enabledActions = enabledActionsNames.map((action) => {
            return ACTION_METADATA.flatMap((a) => [a, a.subAction]).find((a) => a?.id === action)
        })

        // Filter out parent actions if their subaction is also enabled (show only subaction)
        const actionsToShow = enabledActions.filter((action) => {
            if (!action?.shortName) {
                return false
            }

            // If this is a parent action and its subaction is enabled, skip it
            if (action.subAction?.id && enabledActionsNames.includes(action.subAction.id)) {
                return false
            }

            return true
        })

        if (actionsToShow.length === 0) {
            return <span className={baseClasses}>{t("chatInput.auto.none")}</span>
        }

        return (
            <span className={baseClasses}>
                {actionsToShow.map((action, index) => (
                    <span key={action?.id}>
                        {action ? autoApproveText(action, "short", t) : undefined}
                        {index < actionsToShow.length - 1 && ", "}
                    </span>
                ))}
            </span>
        )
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

    return (
        <div className="relative select-none" ref={ref} style={style}>
            <button
                aria-expanded={isModalVisible}
                aria-label={t(isModalVisible ? "chatInput.auto.close" : "chatInput.auto.open")}
                className="group flex w-full min-h-11 cursor-pointer items-center gap-1.5 rounded-chat border-0 bg-transparent px-4 py-2 text-left text-sm text-description hover:text-foreground aria-expanded:text-foreground focus-visible:outline-1 focus-visible:outline-border"
                onClick={() => setIsModalVisible((visible) => !visible)}
                ref={buttonRef}
                type="button">
                <ShieldCheckIcon aria-hidden="true" className="mr-0.5 size-4 shrink-0" />
                <span className="whitespace-nowrap text-foreground">{t("chatInput.auto.title")}</span>
                {getEnabledActionsText()}
                <ChevronDownIcon aria-hidden="true" className="size-4 shrink-0 group-aria-expanded:rotate-180" />
            </button>

            <AutoApproveModal
                buttonRef={buttonRef}
                isVisible={isModalVisible}
                saveSettings={saveSettings}
                setIsVisible={setIsModalVisible}
            />
        </div>
    )
})

AutoApproveBar.displayName = "AutoApproveBar"

export default AutoApproveBar

import { ChevronDownIcon, ChevronRightIcon } from "lucide-react"
import { forwardRef, useRef, useState } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { getAsVar, VSC_TITLEBAR_INACTIVE_FOREGROUND } from "@/utils/vscStyles"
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
    const buttonRef = useRef<HTMLDivElement>(null)

    const handleNavigateToFeatures = (e: React.MouseEvent) => {
        e.preventDefault()
        e.stopPropagation()
        navigateToSettings("features")
    }

    const getEnabledActionsText = () => {
        const baseClasses = isModalVisible
            ? "text-foreground truncate"
            : "text-muted-foreground group-hover:text-foreground truncate"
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

    const borderColor = `color-mix(in srgb, ${getAsVar(VSC_TITLEBAR_INACTIVE_FOREGROUND)} 20%, transparent)`
    const borderGradient = `linear-gradient(to bottom, ${borderColor} 0%, transparent 50%)`
    const bgGradient = `linear-gradient(to bottom, color-mix(in srgb, var(--vscode-sideBar-background) 96%, white) 0%, transparent 80%)`

    // If YOLO mode is enabled, show disabled message
    if (yoloModeToggled) {
        return (
            <div
                className="mx-3.5 select-none break-words relative"
                ref={ref}
                style={{
                    borderTop: `0.5px solid ${borderColor}`,
                    borderRadius: "4px 4px 0 0",
                    background: bgGradient,
                    opacity: 0.5,
                    ...style,
                }}>
                {/* Left border gradient */}
                <div
                    className="absolute left-0 pointer-events-none"
                    style={{
                        width: 0.5,
                        top: 3,
                        height: "100%",
                        background: borderGradient,
                    }}
                />
                {/* Right border gradient */}
                <div
                    className="absolute right-0 top-0 pointer-events-none"
                    style={{
                        width: 0.5,
                        top: 3,
                        height: "100%",
                        background: borderGradient,
                    }}
                />

                <div className="pt-4 pb-3.5 px-3.5">
                    <div className="text-sm mb-1">{t("chatInput.auto.yolo")}</div>
                    <div className="text-muted-foreground text-xs">
                        <ChatUiText
                            slots={{
                                settings: (
                                    <span
                                        className="underline cursor-pointer hover:text-foreground"
                                        onClick={handleNavigateToFeatures}>
                                        {t("chatInput.auto.disableSettings")}
                                    </span>
                                ),
                            }}
                            text={t("chatInput.auto.yoloEnabled", { settings: "{settings}" })}
                        />
                    </div>
                </div>
            </div>
        )
    }

    return (
        <div
            className="mx-3.5 select-none break-words relative"
            ref={ref}
            style={{
                border: `0.5px solid ${borderColor}`,
                borderRadius: "4px",
                background: bgGradient,
                ...style,
            }}>
            {/* Left border gradient */}
            <div
                className="absolute left-0 pointer-events-none"
                style={{
                    width: 0.5,
                    top: 3,
                    height: "100%",
                    background: borderGradient,
                }}
            />
            {/* Right border gradient */}
            <div
                className="absolute right-0 top-0 pointer-events-none"
                style={{
                    width: 0.5,
                    top: 3,
                    height: "100%",
                    background: borderGradient,
                }}
            />

            <div
                aria-expanded={isModalVisible}
                aria-label={t(isModalVisible ? "chatInput.auto.close" : "chatInput.auto.open")}
                className="group cursor-pointer pt-3 pb-3.5 pr-2 px-3.5 flex items-center justify-between gap-0"
                onClick={() => {
                    setIsModalVisible((prev) => !prev)
                }}
                onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault()
                        e.stopPropagation()
                        setIsModalVisible((prev) => !prev)
                    }
                }}
                ref={buttonRef}
                role="button"
                tabIndex={0}>
                <div className="flex flex-nowrap items-center gap-1 min-w-0 flex-1">
                    <span className="whitespace-nowrap">{t("chatInput.auto.title")}</span>
                    {getEnabledActionsText()}
                </div>
                {isModalVisible ? <ChevronDownIcon size={16} /> : <ChevronRightIcon size={16} />}
            </div>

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

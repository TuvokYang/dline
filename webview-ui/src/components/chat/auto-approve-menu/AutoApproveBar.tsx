import { AnimatePresence } from "framer-motion"
import { ShieldCheckIcon } from "lucide-react"
import { forwardRef, useCallback, useRef, useState } from "react"
import { useMenuBounds } from "@/components/common/PopupModalContainer"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useAutoApproveActions } from "@/hooks/useAutoApproveActions"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ChatUiText } from "../chat-view/components/ChatUiText"
import { MenuBounds } from "../input/ComposerMenu"
import { ComposerMenuButton } from "../input/ComposerMenuButton"
import { WorkspaceIndicator } from "../input/WorkspaceIndicator"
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
    const {
        yoloModeToggled,
        navigateToSettings,
        workspaceRoots,
        primaryRootIndex,
        worktreesEnabled,
        taskViewState,
        commandDirectory,
    } = useExtensionState()
    const directory =
        commandDirectory &&
        commandDirectory.taskId === taskViewState?.taskId &&
        commandDirectory.taskInstanceId === taskViewState.taskInstanceId
            ? commandDirectory
            : undefined
    const bar = useRef<{ element: HTMLDivElement | null }>({ element: null })
    const attachBar = useCallback(
        (element: HTMLDivElement | null) => {
            bar.current.element = element
            if (typeof ref === "function") ref(element)
            else if (ref) ref.current = element
        },
        [ref],
    )
    const bounds = useMenuBounds(bar)
    const location = (
        <MenuBounds.Provider value={bounds}>
            <WorkspaceIndicator
                directory={directory}
                key={taskViewState?.taskInstanceId}
                primary={primaryRootIndex}
                roots={workspaceRoots ?? []}
                worktreesEnabled={worktreesEnabled}
            />
        </MenuBounds.Provider>
    )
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
            <div className="select-none break-words px-4 py-2.5" ref={attachBar} style={style}>
                <div className="composer-toolbar mb-1 flex min-w-0 items-center gap-1 text-sm">
                    <span className="truncate">{t("chatInput.auto.yolo")}</span>
                    {location}
                </div>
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
    const title = t("chatInput.auto.title")

    return (
        <div
            className="composer-toolbar relative flex min-w-0 select-none items-center gap-1 px-2 py-2 has-[+.composer-queue]:pb-0"
            onKeyDown={(event) => {
                if (event.key !== "Escape" || !isModalVisible) return
                event.stopPropagation()
                setIsModalVisible(false)
                buttonRef.current?.focus()
            }}
            ref={attachBar}
            style={style}>
            <ComposerMenuButton
                heading={title}
                icon={ShieldCheckIcon}
                label={t(isModalVisible ? "chatInput.auto.close" : "chatInput.auto.open")}
                onToggle={() => setIsModalVisible((visible) => !visible)}
                open={isModalVisible}
                ref={buttonRef}
                text={title}>
                {actions.length === 0
                    ? t("chatInput.auto.none")
                    : actions.map((action) => <span key={action.id}>{autoApproveText(action, "label", t)}</span>)}
            </ComposerMenuButton>
            {location}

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

import { VSCodeCheckbox } from "@vscode/webview-ui-toolkit/react"
import React, { useRef } from "react"
import { useClickAway } from "react-use"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useAutoApproveActions } from "@/hooks/useAutoApproveActions"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { getAsVar, VSC_DESCRIPTION_FOREGROUND } from "@/utils/vscStyles"
import AutoApproveMenuItem from "./AutoApproveMenuItem"
import type { updateAutoApproveSettings } from "./AutoApproveSettingsAPI"
import { ACTION_GROUPS, NOTIFICATIONS_SETTING } from "./constants"

interface AutoApproveModalProps {
    isVisible: boolean
    saveSettings?: typeof updateAutoApproveSettings
    setIsVisible: (visible: boolean) => void
    buttonRef: React.RefObject<HTMLDivElement>
}

const AutoApproveModal: React.FC<AutoApproveModalProps> = ({ isVisible, saveSettings, setIsVisible, buttonRef }) => {
    const { t } = useUiTranslation()
    const { autoApprovalSettings } = useExtensionState()
    const { isChecked, updateAction, updateNotifications } = useAutoApproveActions(saveSettings)
    const modalRef = useRef<HTMLDivElement>(null)

    useClickAway(modalRef, (e) => {
        // Skip if click was on the button that toggles the modal
        if (buttonRef.current?.contains(e.target as Node)) {
            return
        }
        setIsVisible(false)
    })

    if (!isVisible) {
        return null
    }

    return (
        <div
            className="absolute bottom-full left-0 right-0 z-50 bg-(--vscode-editor-background) shadow-lg border border-(--vscode-panel-border) rounded"
            ref={modalRef}>
            <div
                className="overflow-y-auto pb-3 px-3.5 overscroll-contain"
                style={{
                    maxHeight: "60vh",
                }}>
                <div className="mb-2.5 text-muted-foreground text-xs cursor-pointer" onClick={() => setIsVisible(false)}>
                    {t("chatInput.auto.description")}{" "}
                    <a
                        className="text-link hover:text-link-hover"
                        href="https://docs.dline.cc/features/auto-approve/"
                        rel="noopener"
                        style={{ fontSize: "inherit" }}
                        target="_blank">
                        {t("chatInput.auto.docs")}
                    </a>
                </div>

                <div className="@container/approval space-y-2">
                    {ACTION_GROUPS.map(({ id, actions }) => (
                        <fieldset className="m-0 min-w-0 border-0 border-t border-(--vscode-panel-border) px-0 py-1" key={id}>
                            <legend className="pr-2 text-xs font-semibold text-foreground">
                                {t(`chatInput.auto.group.${id}`)}
                            </legend>
                            <div className="grid grid-cols-1 gap-x-3 @min-[360px]/approval:grid-cols-2 @min-[700px]/approval:grid-cols-3">
                                {actions.map((action) => (
                                    <AutoApproveMenuItem
                                        action={action}
                                        isChecked={isChecked}
                                        key={action.id}
                                        onToggle={updateAction}
                                    />
                                ))}
                            </div>
                        </fieldset>
                    ))}
                </div>

                {/* Separator line */}
                <div
                    style={{
                        height: "0.5px",
                        background: getAsVar(VSC_DESCRIPTION_FOREGROUND),
                        opacity: 0.1,
                        margin: "8px 0",
                    }}
                />

                {/* Notifications toggle */}
                <div className="flex items-center gap-2">
                    <VSCodeCheckbox
                        checked={autoApprovalSettings.enableNotifications}
                        onChange={async (e: any) => {
                            const checked = e.target.checked === true
                            await updateNotifications(NOTIFICATIONS_SETTING, checked)
                        }}>
                        <span className="text-sm">{t("chatInput.auto.notifications")}</span>
                    </VSCodeCheckbox>
                </div>
                <div className="mt-1 text-xs text-muted-foreground">{t("chatInput.auto.notificationsPrivacy")}</div>
            </div>
        </div>
    )
}

export default AutoApproveModal

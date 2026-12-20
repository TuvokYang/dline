import { VSCodeCheckbox } from "@vscode/webview-ui-toolkit/react"
import { motion, useIsPresent, useReducedMotion } from "framer-motion"
import React, { useRef } from "react"
import { useClickAway } from "react-use"
import { TargetLink } from "@/components/common/TargetLink"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useAutoApproveActions } from "@/hooks/useAutoApproveActions"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { getAsVar, VSC_DESCRIPTION_FOREGROUND } from "@/utils/vscStyles"
import AutoApproveMenuItem from "./AutoApproveMenuItem"
import type { updateAutoApproveSettings } from "./AutoApproveSettingsAPI"
import { ACTION_GROUPS, NOTIFICATIONS_SETTING } from "./constants"

interface AutoApproveModalProps {
    saveSettings?: typeof updateAutoApproveSettings
    setIsVisible: (visible: boolean) => void
    buttonRef: React.RefObject<HTMLButtonElement>
}

const AutoApproveModal: React.FC<AutoApproveModalProps> = ({ saveSettings, setIsVisible, buttonRef }) => {
    const visible = useIsPresent()
    const reduceMotion = useReducedMotion()
    const { t } = useUiTranslation()
    const { autoApprovalSettings } = useExtensionState()
    const { isChecked, updateAction, updateNotifications } = useAutoApproveActions(saveSettings)
    const modalRef = useRef<HTMLDivElement>(null)

    useClickAway(modalRef, (e) => {
        // Skip if click was on the button that toggles the modal
        if (!visible || buttonRef.current?.contains(e.target as Node)) {
            return
        }
        setIsVisible(false)
    })

    return (
        <motion.div
            animate={{ clipPath: "inset(0% 0 0)" }}
            aria-hidden={!visible}
            className="absolute inset-x-0 bottom-full z-50 flex max-h-[60vh] flex-col overflow-hidden rounded-t-chat border border-(--vscode-panel-border) bg-(--queue-surface) shadow-lg aria-hidden:pointer-events-none"
            exit={{ clipPath: "inset(100% 0 0)" }}
            initial={{ clipPath: "inset(100% 0 0)" }}
            ref={modalRef}
            transition={{ duration: reduceMotion ? 0 : 0.16, ease: "easeOut" }}>
            <div className="shrink-0 px-3.5 py-3 text-description text-xs cursor-pointer" onClick={() => setIsVisible(false)}>
                {t("chatInput.auto.description")}{" "}
                <TargetLink
                    className="text-link hover:text-link-hover"
                    href="https://docs.dline.cc/features/auto-approve/"
                    rel="noopener"
                    style={{ fontSize: "inherit" }}
                    target="_blank">
                    {t("chatInput.auto.docs")}
                </TargetLink>
            </div>
            <div className="min-h-0 overflow-y-auto overscroll-contain px-3.5 pb-3" data-testid="auto-approve-options">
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
                <div className="mt-1 text-xs text-description">{t("chatInput.auto.notificationLocation")}</div>
            </div>
        </motion.div>
    )
}

export default AutoApproveModal

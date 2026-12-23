import React, { useCallback, useEffect, useState } from "react"
import WhatsNewModal from "@/components/common/WhatsNewModal"
import HistoryPreview from "@/components/history/HistoryPreview"
import HomeHeader from "@/components/welcome/HomeHeader"
import { SuggestedTasks } from "@/components/welcome/SuggestedTasks"
import { WelcomeSectionProps } from "../../types/chatTypes"

/**
 * Welcome section shown when there's no active task
 * Includes info banner, announcements, home header, and history preview
 */
export const WelcomeSection: React.FC<WelcomeSectionProps> = ({
    showAnnouncement,
    hideAnnouncement,
    showHistoryView,
    version,
    taskHistory,
    shouldShowQuickWins,
}) => {
    // Track if we've shown the "What's New" modal this session
    const [hasShownWhatsNewModal, setHasShownWhatsNewModal] = useState(false)
    const [showWhatsNewModal, setShowWhatsNewModal] = useState(false)

    // Show What's New modal on first launch after version update
    useEffect(() => {
        if (showAnnouncement && !hasShownWhatsNewModal) {
            setShowWhatsNewModal(true)
            setHasShownWhatsNewModal(true)
        }
    }, [showAnnouncement, hasShownWhatsNewModal])

    const handleCloseWhatsNewModal = useCallback(() => {
        setShowWhatsNewModal(false)
        hideAnnouncement()
    }, [hideAnnouncement])

    return (
        <div className="flex flex-col flex-1 w-full h-full p-0 m-0">
            <WhatsNewModal onClose={handleCloseWhatsNewModal} open={showWhatsNewModal} version={version} />
            <div className={`overflow-hidden flex flex-col pb-2.5 ${shouldShowQuickWins ? "" : "flex-1 min-h-0"}`}>
                <HomeHeader shouldShowQuickWins={shouldShowQuickWins} />
                {!showWhatsNewModal && (
                    <>{!shouldShowQuickWins && taskHistory.length > 0 && <HistoryPreview showHistoryView={showHistoryView} />}</>
                )}
            </div>
            <SuggestedTasks shouldShowQuickWins={shouldShowQuickWins} />
        </div>
    )
}

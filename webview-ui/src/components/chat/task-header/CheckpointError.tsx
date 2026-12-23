import { CHECKPOINT_SLOW_START } from "@shared/ExtensionMessage"
import { CheckpointRetryRequest } from "@shared/proto/dline/checkpoints"
import { useState } from "react"
import { TargetLink } from "@/components/common/TargetLink"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { CheckpointsServiceClient } from "@/services/grpc-client"

interface CheckpointErrorProps {
    checkpointManagerErrorMessage?: string
    retry?: "available" | "running"
    taskId?: string
    taskInstanceId?: string
    handleCheckpointSettingsClick: () => void
}
export const CheckpointError: React.FC<CheckpointErrorProps> = ({
    checkpointManagerErrorMessage,
    retry,
    taskId,
    taskInstanceId,
    handleCheckpointSettingsClick,
}) => {
    const { t } = useUiTranslation()
    const [isRetrying, setIsRetrying] = useState(false)
    const [refused, setRefused] = useState(false)
    const showGitInstructions = checkpointManagerErrorMessage?.includes("Git must be installed to use checkpoints.")

    if (!checkpointManagerErrorMessage) {
        return null
    }

    const handleRetry = async () => {
        setIsRetrying(true)
        setRefused(false)
        try {
            const result = await CheckpointsServiceClient.retryCheckpointInitialization(
                CheckpointRetryRequest.create({ taskId, taskInstanceId }),
            )
            setRefused(!result.value)
        } catch {
            setRefused(true)
        } finally {
            setIsRetrying(false)
        }
    }

    return (
        <div className="flex w-full min-w-0">
            <Alert
                className="min-w-0"
                title={t(retry ? "chatInput.checkpoint.failed" : "chatInput.checkpoint.warning")}
                variant={retry ? "danger" : "warning"}>
                <AlertDescription className="max-h-[30vh] min-w-0 overflow-y-auto overscroll-contain whitespace-pre-wrap wrap-anywhere leading-5">
                    {checkpointManagerErrorMessage === CHECKPOINT_SLOW_START
                        ? t("chatInput.checkpoint.slowStart")
                        : checkpointManagerErrorMessage}
                </AlertDescription>
                {refused && retry === "available" && <span role="status">{t("chatInput.checkpoint.notConfirmed")}</span>}
                <div className="flex flex-wrap items-center justify-end gap-2">
                    {retry && (
                        <Button disabled={isRetrying || retry === "running"} onClick={handleRetry} variant="ghost">
                            {t(
                                isRetrying || retry === "running"
                                    ? "chatInput.checkpoint.retrying"
                                    : "chatInput.checkpoint.retry",
                            )}
                        </Button>
                    )}
                    <Button onClick={handleCheckpointSettingsClick} variant="ghost">
                        {t("chatInput.checkpoint.settings")}
                    </Button>
                    {showGitInstructions && (
                        <TargetLink className="text-link underline" href="https://docs.dline.cc/core-workflows/checkpoints/">
                            {t("chatInput.checkpoint.instructions")}
                        </TargetLink>
                    )}
                </div>
            </Alert>
        </div>
    )
}

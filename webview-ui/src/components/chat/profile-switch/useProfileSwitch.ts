import type { ProfileSwitchSnapshot } from "@shared/profile-switch"
import { PlanActMode, ProfileSwitchOperationRequest, ProfileSwitchRequest, ProfileSwitchStatus } from "@shared/proto/dline/state"
import type { Mode } from "@shared/storage/types"
import { useMemo } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { StateServiceClient } from "../../../services/grpc-client"

interface UseProfileSwitchResult {
    requestSwitch: (targetProfile: string, targetModes: Mode[]) => Promise<void>
    confirmSwitch: (operationId: string) => Promise<void>
    cancelSwitch: (operationId: string) => Promise<void>
    statusText?: string
    error?: string
}

/** Convert a shared mode to its protobuf value. */
function toProtoMode(mode: Mode): PlanActMode {
    return mode === "plan" ? PlanActMode.PLAN : PlanActMode.ACT
}

/** Selecting a Profile changes bindings only. The composer keeps ownership of any unsent draft. */
async function requestSwitch(targetProfile: string, targetModes: Mode[]): Promise<void> {
    if (targetModes.length === 0) return
    try {
        const response = await StateServiceClient.requestProfileSwitch(
            ProfileSwitchRequest.create({ targetProfile, targetModes: targetModes.map(toProtoMode) }),
        )
        // Rejected and in-progress requests publish no snapshot.
        if (response.status === ProfileSwitchStatus.PROFILE_SWITCH_STATUS_REJECTED) {
            console.error("Profile switch rejected", response.error ?? "no reason reported")
        } else if (response.status === ProfileSwitchStatus.PROFILE_SWITCH_STATUS_IN_PROGRESS) {
            console.error("Profile switch deferred: another transition owns the task", response.operationId)
        }
    } catch (error: unknown) {
        console.error("Profile switch request failed", error)
    }
}

async function confirmSwitch(operationId: string): Promise<void> {
    await StateServiceClient.confirmProfileSwitch(ProfileSwitchOperationRequest.create({ operationId })).catch(() => undefined)
}

async function cancelSwitch(operationId: string): Promise<void> {
    await StateServiceClient.cancelProfileSwitch(ProfileSwitchOperationRequest.create({ operationId })).catch(() => undefined)
}

/** The backend owns serialization; only its published phase drives the selector. */
export function useProfileSwitch(profileSwitch?: ProfileSwitchSnapshot): UseProfileSwitchResult {
    const { t } = useUiTranslation()
    const statusText = useMemo(() => {
        switch (profileSwitch?.phase) {
            case "preflighting":
                return t("chatInput.switch.checkingTarget")
            case "awaiting_confirmation":
                return t("chatInput.switch.confirmationRequired")
            case "committing":
                return t("chatInput.switch.activating", {
                    profile: profileSwitch.targetProfile ?? t("chatInput.switch.targetProfile"),
                })
            case "failed":
                return undefined
            default:
                return undefined
        }
    }, [profileSwitch, t])

    return {
        requestSwitch,
        confirmSwitch,
        cancelSwitch,
        statusText,
        error: profileSwitch?.phase === "failed" ? profileSwitch.error : undefined,
    }
}

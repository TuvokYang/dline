import { HostProvider } from "@/hosts/host-provider"
import { HostRegistryInfo } from "@/registry"
import { ShowMessageType } from "@/shared/proto/dline/host/window"
import { Logger } from "@/shared/services/Logger"
import { resolveUiLanguage } from "@/shared/UiLanguage"
import type { TaskConfig } from "../types/TaskConfig"

/** Share the live notification across validation and execution, never restored chat messages. */
export function notifyExplanationFailure(config: TaskConfig, detail: string): void {
    // Dismissal or a missing host cannot delay or replace the tool result.
    void showFailure(config, detail).catch(() => Logger.warn("Could not show the explanation failure notification"))
}

async function showFailure(config: TaskConfig, detail: string): Promise<void> {
    if (config.taskState.operationSignal.aborted) return
    const preference = config.services.stateManager.getUiLanguagePreference()
    const language = resolveUiLanguage(preference, HostRegistryInfo.get()?.displayLanguage)
    const message = language === "zh-CN" ? `生成变更说明失败：${detail}` : `Failed to generate explanations: ${detail}`
    await HostProvider.window.showMessage({ type: ShowMessageType.ERROR, message })
}

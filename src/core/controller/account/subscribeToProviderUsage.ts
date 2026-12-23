import type { ProviderUsageRequest } from "@shared/proto/dline/account"
import { AccountUsage } from "@shared/proto/dline/state"
import { accountUsageToProto } from "@shared/proto-conversions/account-usage-conversion"
import type { Controller } from ".."
import { getRequestRegistry, type StreamingResponseHandler } from "../grpc-handler"

/** Deliver in order for this consumer only. Never make the workspace reader await a Webview. */
export async function subscribeToProviderUsage(
    controller: Controller,
    request: ProviderUsageRequest,
    stream: StreamingResponseHandler<AccountUsage>,
    requestId?: string,
): Promise<void> {
    if (!requestId || !controller.isUiAttached()) return
    const profileId = request.profileId.trim()
    if (!profileId) throw new Error("A Provider Profile ID is required.")
    let active = true
    let delivery = Promise.resolve()
    const unsubscribe = controller.subscribeProviderUsage(profileId, (value) => {
        const next = delivery.then(async () => {
            if (active && controller.isUiAttached()) await stream(accountUsageToProto(value) ?? AccountUsage.create(), false)
        })
        delivery = next.catch(() => undefined)
        return next
    })
    const cleanup = () => {
        active = false
        unsubscribe()
    }
    try {
        getRequestRegistry().registerRequest(requestId, cleanup, { type: "provider_usage" }, stream)
    } catch (error) {
        cleanup()
        throw error
    }
}

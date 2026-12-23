import type { WindowServiceClientInterface } from "@generated/hosts/host-bridge-client-types"
import { ShowMessageType } from "@shared/proto/dline/host"
import {
    TaskNoticeRequest_Action as Action,
    type TaskNotice_Mode as Mode,
    type TaskNotice,
    type TaskNoticeRequest,
    type TaskNoticeResult,
} from "@shared/proto/dline/ui"
import { Logger } from "@shared/services/Logger"

export interface DesktopDelivery {
    show(notice: TaskNotice, act: (request: TaskNoticeRequest) => Promise<TaskNoticeResult>, closed: () => void): Promise<void>
    retire(id: string, mode: Mode): void
}

export function windowPrompt(client: Pick<WindowServiceClientInterface, "showMessage">) {
    return async (message: string, action: string): Promise<boolean> => {
        const response = await client.showMessage({
            type: ShowMessageType.INFORMATION,
            message,
            options: { modal: false, items: [action] },
        })
        return response.selectedOption === action
    }
}

type DesktopClient = Pick<WindowServiceClientInterface, "showDesktopNotice" | "withdrawDesktopNotice">

/** Only a confirmed delivery failure is safe to replace. Never retry an uncertain response. */
export class BridgeDelivery implements DesktopDelivery {
    private readonly pending = new Set<string>()

    constructor(private readonly client: DesktopClient) {}

    async show(
        notice: TaskNotice,
        act: (request: TaskNoticeRequest) => Promise<TaskNoticeResult>,
        closed: () => void,
    ): Promise<void> {
        const { id } = notice
        this.pending.add(id)
        let response: TaskNoticeRequest
        try {
            response = await this.client.showDesktopNotice(notice)
        } catch {
            Logger.warn("[Notifications] HostBridge delivery outcome unknown")
            this.retire(id)
            closed()
            return
        }
        if (!this.pending.delete(id)) return
        if (response.id !== id) {
            Logger.warn("[Notifications] Ignored mismatched desktop response")
            return closed()
        }
        if (response.action === Action.UNAVAILABLE) throw new Error("Desktop notification unavailable")
        try {
            if (response.action === Action.DISMISS) return
            const result = await act(response)
            if (!result.accepted) Logger.warn("[Notifications] Desktop action was not accepted")
        } catch {
            Logger.warn("[Notifications] Could not confirm the desktop action; check the original task")
        } finally {
            closed()
        }
    }

    retire(id: string): void {
        if (!this.pending.delete(id)) return
        void this.client.withdrawDesktopNotice({ value: id }).catch(() => {
            Logger.warn("[Notifications] Could not withdraw desktop notification")
        })
    }
}

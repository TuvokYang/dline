import { randomUUID } from "node:crypto"
import { basename } from "node:path"
import { dueAwayInteraction, hasInteractionDeadline } from "@core/task/kernel/away"
import type { ActiveTaskSession } from "@core/task/session/ActiveTaskSession"
import type {
    CanonicalDialogProjection,
    CanonicalTaskViewProjection,
} from "@core/task/view/canonical/CanonicalTaskViewProjection"
import type { WindowNotices } from "@integrations/notifications/WindowNotices"
import { readCommandRow } from "@shared/commandRow"
import type { UiMessage } from "@shared/ExtensionMessage"
import { getLastTaskProgressText } from "@shared/getApiMetrics"
import { SEMANTIC_INPUT_SCHEMA_VERSION } from "@shared/input-semantics/document"
import { SEMANTIC_INPUT_PARSER_VERSION } from "@shared/input-semantics/lexer"
import { DispatchInteractionRequest } from "@shared/proto/dline/task"
import { TaskNoticeRequest_Action as Action, TaskNoticeCard, type TaskNoticeRequest } from "@shared/proto/dline/ui"
import { toProtoSemanticInputDocument } from "@shared/proto-conversions/input-semantics/document"
import { Logger } from "@shared/services/Logger"
import type { Controller } from ".."
import { dispatchInteraction } from "./dispatchInteraction"

const approvalKinds = new Set([
    "tool_approval",
    "command_approval",
    "mcp_approval",
    "browser_approval",
    "hosted_web_approval",
    "subagent_approval",
    "spawn_task_approval",
])

function supported(dialog: CanonicalDialogProjection): boolean {
    const allows = (action: string) =>
        dialog.actions.some((item) => item.enabled && item.actionId === action && item.payloadPolicy === "draft")
    return dialog.kind === "followup" ? allows("reply") : approvalKinds.has(dialog.kind) && allows("approve") && allows("reject")
}

function readContent(row: UiMessage, dialog: CanonicalDialogProjection): Partial<TaskNoticeCard> | undefined {
    if (!row.text || !row.ask) return undefined
    if (dialog.kind === "followup") {
        if (row.ask !== "followup") return undefined
        const value: unknown = JSON.parse(row.text)
        if (!value || typeof value !== "object" || !("question" in value) || !("options" in value)) return undefined
        const { question, options } = value
        if (
            typeof question !== "string" ||
            !Array.isArray(options) ||
            !options.length ||
            !options.every((item) => typeof item === "string")
        )
            return undefined
        return { question, options }
    }
    if (row.ask === "command") {
        const { command, workingDirectory } = readCommandRow(row)
        return { command, directory: workingDirectory }
    }
    // Only the normal tool approval contract supports these buttons. Special dialogs
    // (new task, checklist changes, issue creation) keep their own controls.
    if (!["tool", "use_mcp_server", "browser_action_launch", "use_subagents", "spawn_task"].includes(row.ask)) return undefined
    if (!row.text.trimStart().startsWith("{")) return { tool: row.ask, detail: row.text }
    const presentation: unknown = JSON.parse(row.text)
    const name = presentation && typeof presentation === "object" && "tool" in presentation ? presentation.tool : undefined
    return { tool: typeof name === "string" ? name : row.ask, detail: JSON.stringify(presentation) }
}

/** A quick reply is plain text, not a command composer. In particular a model option must never activate a slash command. */
function note(text: string) {
    // The dialog requires a draft even when the optional approval note is blank.
    if (!text) return { text: "", images: [], files: [] }
    return {
        text,
        images: [],
        files: [],
        semanticInput: toProtoSemanticInputDocument({
            documentId: randomUUID(),
            schemaVersion: SEMANTIC_INPUT_SCHEMA_VERSION,
            parserVersion: SEMANTIC_INPUT_PARSER_VERSION,
            catalogRevision: "0",
            rawText: text,
            nodes: [{ kind: "literal", source: "app_action", text }],
            resources: [],
        }),
    }
}

function responseFor(card: TaskNoticeCard, request: TaskNoticeRequest) {
    const text = request.text?.trim() ?? ""
    if (card.question !== undefined) {
        if (request.action !== Action.REPLY) return undefined
        if (request.option === undefined) return text ? { actionId: "reply", draft: note(text) } : undefined
        if (!Number.isInteger(request.option)) return undefined
        const choice = card.options[request.option]
        if (choice === undefined) return undefined
        return { actionId: "reply", draft: note(text ? `${choice}: ${text}` : choice) }
    }
    if (request.option !== undefined || (request.action !== Action.APPROVE && request.action !== Action.REJECT)) return undefined
    return { actionId: request.action === Action.APPROVE ? "approve" : "reject", draft: note(text) }
}

/** One live opening. Existing dialogs are already visible on restore and must not notify again. */
export class DialogNotices {
    private readonly initialRevision: number
    private readonly active = new Map<string, () => void>()

    constructor(
        private readonly owner: Controller,
        private readonly session: ActiveTaskSession,
        private readonly notices: WindowNotices,
    ) {
        this.initialRevision = session.state().revision
    }

    committed(view: CanonicalTaskViewProjection): void {
        if (!this.active.size && !view.primary && !view.approvals.length) return
        if (this.owner.task !== this.session || !this.owner.isUiAttached()) return
        const live = new Set<string>()
        const inspect = (dialog: CanonicalDialogProjection) => {
            if (dialog.status !== "awaiting" || dialog.createdRevision <= this.initialRevision || !supported(dialog)) return
            const key = JSON.stringify([dialog.turnId, dialog.interactionId, dialog.receiverGeneration, dialog.createdRevision])
            if (!this.current(dialog)) return
            live.add(key)
            if (this.active.has(key)) return
            // Missing durable rows may arrive on the next commit. Disabled notices must never replay.
            if (!this.owner.stateManager.getGlobalSettingsKey("autoApprovalSettings").enableNotifications) {
                this.active.set(key, () => {})
                return
            }
            try {
                const release = this.publish(dialog)
                if (release) this.active.set(key, release)
            } catch {
                // One malformed presentation must not withdraw other pending approvals.
                this.active.set(key, () => {})
                Logger.warn("[Notifications] Failed to present a task dialog")
            }
        }
        if (view.primary) inspect(view.primary)
        for (const approval of view.approvals) inspect(approval)
        for (const [key, release] of this.active) {
            if (live.has(key)) continue
            this.active.delete(key)
            release()
        }
    }

    private current(dialog: CanonicalDialogProjection): boolean {
        if (this.owner.task !== this.session || !this.owner.isUiAttached() || !this.session.writable) return false
        const state = this.session.state()
        const { generation, halt, turn, dialog: dialogs } = state
        if (halt.status !== "idle" || generation !== dialog.receiverGeneration) return false
        if (
            dialog.blockId &&
            (!turn.manualApprovalBlockIds.includes(dialog.blockId) ||
                !turn.blocks.some((block) => block.blockId === dialog.blockId && block.phase === "awaiting_approval"))
        )
            return false
        const source = dialog.blockId ? dialogs.approvalsByBlock[dialog.blockId] : dialogs.primary
        if (
            source?.status !== "awaiting" ||
            source.acceptedResponse ||
            source.turnId !== dialog.turnId ||
            source.interactionId !== dialog.interactionId ||
            source.createdRevision !== dialog.createdRevision ||
            source.receiverGeneration !== dialog.receiverGeneration ||
            source.kind !== dialog.kind ||
            source.presentationRef !== dialog.presentationRef
        )
            return false
        // An action can race the host timer. Use the kernel's deadline policy, including revocations.
        return (
            !hasInteractionDeadline(source) ||
            !dueAwayInteraction(state, {
                type: "away.deadline_due",
                generation,
                interactionId: source.interactionId,
                turnId: source.turnId,
                receiverGeneration: source.receiverGeneration,
                deadlineAt: source.deadline.deadlineAt,
                now: Date.now(),
            })
        )
    }

    private publish(dialog: CanonicalDialogProjection) {
        const session = this.session
        const notices = this.notices
        const rows = session.messages.durableClineMessages
        const anchors = rows.filter((row) => row.type === "ask" && row.interactionId === dialog.interactionId && !row.partial)
        if (anchors.length !== 1) return
        const row = anchors[0]
        const content = readContent(row, dialog)
        if (!content) return
        const card = TaskNoticeCard.create({
            ...content,
            taskId: session.taskId,
            taskTitle: session.messages.getTaskTitleMessage()?.text ?? session.taskId,
            workspace: basename(session.owners.commandDirectory.location.rootPath),
            remote: notices.host.remote,
            checklist: session.owners.toolState.currentFocusChainChecklist || getLastTaskProgressText(rows) || undefined,
        })
        const zh = notices.host.language() === "zh-CN"
        const body =
            card.question !== undefined
                ? zh
                    ? "Dline：有问题等待回复"
                    : "Dline: Reply needed"
                : zh
                  ? "Dline：有操作等待授权"
                  : "Dline: Approval needed"
        return notices.publish({ taskId: session.taskId, messageTs: row.ts }, body, zh ? "快速处理" : "Quick review", {
            owner: this.owner,
            card,
            current: () =>
                this.current(dialog) && this.owner.stateManager.getGlobalSettingsKey("autoApprovalSettings").enableNotifications,
            respond: async (request, stillCurrent) => {
                const response = responseFor(card, request)
                if (!response) return { accepted: false, result: "invalid_action" }
                return dispatchInteraction(
                    this.owner,
                    DispatchInteractionRequest.create({
                        taskId: session.taskId,
                        taskInstanceId: session.taskInstanceId,
                        turnId: dialog.turnId,
                        interactionId: dialog.interactionId,
                        stateRevision: dialog.stateRevision,
                        ...response,
                    }),
                    stillCurrent,
                )
            },
        })
    }
}

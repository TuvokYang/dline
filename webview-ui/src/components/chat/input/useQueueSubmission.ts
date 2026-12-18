import type { InputSemanticCatalog } from "@shared/input-semantics/catalog"
import { normalizeCommandTokens } from "@shared/input-semantics/normalize-command-tokens"
import { useLayoutEffect, useMemo, useRef, useState } from "react"
import type { ChatState } from "../chat-view/types/chatTypes"
import type { InputQueuePanelEntry, InputQueuePanelMode } from "./InputQueuePanel"
import { contentLength } from "./semantic-composer/model"
import type { ComposerSendDraft, ComposerSendRefusal } from "./semantic-composer/send-draft"
import type { InputQueueDraft, InputQueueMutationOutcome } from "./useInputQueue"

export type QueueMutationResult = Promise<boolean | InputQueueMutationOutcome> | undefined

interface SubmissionOptions {
    owner?: string
    chat: Pick<ChatState, "composer" | "activeQuote" | "setActiveQuote" | "restoreDraft">
    catalog: InputSemanticCatalog
    entries?: readonly InputQueuePanelEntry[]
    enqueue?: (draft: InputQueueDraft, mode: InputQueuePanelMode) => QueueMutationResult
    commitEdit?: (id: string, draft: InputQueueDraft) => QueueMutationResult
    follow: () => void
}

interface PendingInput {
    readonly id: string
    readonly owner: string
    readonly draft: InputQueueDraft
    readonly mode: InputQueuePanelMode
    readonly editId?: string
    readonly refusal?: ComposerSendRefusal
}

function refusal(result?: string): ComposerSendRefusal {
    if (result === "queue_full") return "queue_full"
    if (result === "invalid_payload") return "submission_rejected"
    return "input_not_ready"
}

/** A state patch can arrive before its RPC receipt. Never match on text or array position. */
function overlay(entries: readonly InputQueuePanelEntry[], pending: readonly PendingInput[]) {
    if (!pending.length) return entries
    const rows = [...entries]
    for (const item of pending) {
        if (item.refusal) continue
        const index = rows.findIndex((row) => (item.editId ? row.id === item.editId : row.semanticInput?.documentId === item.id))
        if (index < 0) {
            rows.push({ ...item.draft, id: item.editId ?? item.id, mode: item.mode, syncing: true })
        } else {
            rows[index] = { ...rows[index], ...item.draft, syncing: true }
        }
    }
    return rows
}

/** Only the host can deliver an input. This local overlay owns presentation and recovery until acknowledgement. */
export function useQueueSubmission({ owner, chat, catalog, entries = [], enqueue, commitEdit, follow }: SubmissionOptions) {
    const { composer, activeQuote, setActiveQuote, restoreDraft } = chat
    const [pending, setPending] = useState<PendingInput[]>([])
    const [editing, setEditing] = useState<string>()
    const session = useMemo(() => ({ owner }), [owner])
    const current = useRef<typeof session>()
    const latest = useRef(entries)
    latest.current = entries
    useLayoutEffect(() => {
        current.current = session
        setPending([])
        setEditing(undefined)
        return () => {
            current.current = undefined
        }
    }, [session])

    const edited = editing ? entries.find((entry) => entry.id === editing) : undefined
    const failed = pending.find((item) => item.owner === owner && item.refusal)
    useLayoutEffect(() => {
        if (!failed?.refusal || current.current !== session || edited || activeQuote) return
        if (contentLength(composer.engine.getState().segments)) return
        restoreDraft(failed.draft)
        if (failed.editId && entries.some((row) => row.id === failed.editId)) setEditing(failed.editId)
        composer.reportSendRefusal(failed.refusal)
        setPending((items) => items.filter((item) => item !== failed))
    }, [activeQuote, composer, edited, entries, failed, restoreDraft, session])

    const submit = async (capture: ComposerSendDraft, mode: InputQueuePanelMode) => {
        // Retiring the exact segments synchronously also fences a second send in the same event.
        if (capture.segments !== composer.engine.getState().segments) return
        if (!enqueue || !owner) {
            composer.reportSendRefusal("input_not_ready")
            return
        }
        const document =
            capture.semanticInput ?? (capture.semanticDocument && normalizeCommandTokens(capture.semanticDocument, catalog))
        const id = crypto.randomUUID()
        const draft: InputQueueDraft = {
            text: capture.text,
            images: [...capture.images],
            files: [...capture.files],
            ...(activeQuote ? { activeQuote } : {}),
            ...(document ? { semanticInput: { ...document, documentId: id } } : {}),
        }
        const editId = commitEdit ? edited?.id : undefined
        const item: PendingInput = { id, owner, draft, editId, mode: edited?.mode ?? mode }
        setPending((items) => [...items, item])
        setEditing(undefined)
        composer.retire()
        setActiveQuote(null)
        if (!editId) follow()

        let outcome: InputQueueMutationOutcome
        try {
            const result = await (editId && commitEdit ? commitEdit(editId, draft) : enqueue(draft, mode))
            outcome = typeof result === "object" ? result : { accepted: result !== false }
        } catch {
            outcome = { accepted: false, result: "transport_error" }
        }
        if (current.current !== session) return
        const confirmed =
            outcome.accepted ||
            (outcome.result === "transport_error" && latest.current.some((entry) => entry.semanticInput?.documentId === id))
        setPending((items) =>
            confirmed
                ? items.filter((candidate) => candidate !== item)
                : items.map((candidate) => (candidate === item ? { ...item, refusal: refusal(outcome.result) } : candidate)),
        )
    }

    const rows = useMemo(() => overlay(entries, pending), [entries, pending])
    return { rows, submit, setEditing, editing: edited?.id, waitingToRestore: Boolean(failed) }
}

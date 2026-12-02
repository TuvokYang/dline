import type { SemanticInputDocument } from "@shared/input-semantics/document"
import { createReportBugDraft, reportBugDraftSelection, serializeReportBugDraft } from "@shared/report-bug"
import { describe, expect, it, vi } from "vitest"
import { createInitialTaskState, type TaskState } from "../../kernel"
import { NEW_TASK_FEEDBACK_CONTINUATION_MARKER } from "../../new-task/new-task-continuation"
import type { SuccessorHandoffRequest } from "../../new-task/successor-handoff"
import type { EventSubmissionResult } from "../../runtime"
import type { TaskInput } from "../../shell/TaskShell"
import { decodeTaskPayload, encodeTaskPayload } from "../../stores/payload/TaskPayloadCodec"
import type { ToolInvocationEnvelope, ToolResultEnvelope } from "../../stores/payload/TaskPayloadEnvelopes"
import {
    RestoredToolDialogContinuation,
    type RestoredToolDialogPorts,
    selectedFollowupOption,
} from "../RestoredToolDialogContinuation"
import type { UnownedDialogContinuationPort, UnownedDialogResolution } from "../UnownedDialogContinuation"

const TID = "tid-restored"

function invocation(toolName: string, input: Readonly<Record<string, unknown>> = {}): ToolInvocationEnvelope {
    return {
        kind: "tool_invocation",
        toolName,
        input,
        functionId: "call_restored",
        dlineTid: TID,
        presentationId: 1,
        isNativeToolCall: true,
    }
}

function harness(options: {
    readonly toolName: string
    readonly phase?: string
    readonly askText?: string
    /** The runner journaled the interruption as the tool's failed result before the process died. */
    readonly interrupted?: boolean
    readonly fallbackAccepts?: boolean
    /** Termination kept the block's shown completion open as the task's dialog. */
    readonly presentedCompletion?: boolean
    readonly input?: Readonly<Record<string, unknown>>
    readonly publishPostCommit?: RestoredToolDialogPorts["publishPostCommit"]
    readonly reportBug?: RestoredToolDialogPorts["reportBug"]
    /** Admission of the reply; by default nothing in it acts and it stands as typed. */
    readonly admitReply?: RestoredToolDialogPorts["admitReply"]
    readonly consumePlanSwitchToAct?: RestoredToolDialogPorts["consumePlanSwitchToAct"]
}) {
    const interruption: ToolResultEnvelope = { kind: "tool_result", blockId: TID, content: "interrupted", failed: true }
    const stored = new Map<string, unknown>([
        ["ref:invocation", encodeTaskPayload(invocation(options.toolName, options.input))],
        ["ref:interruption", encodeTaskPayload(interruption)],
    ])
    const puts: unknown[] = []
    const payloads = {
        read: vi.fn(async (ref: string) => stored.get(ref)),
        put: vi.fn(async (encoded: unknown) => {
            puts.push(encoded)
            return `ref:put-${puts.length}`
        }),
    } as unknown as RestoredToolDialogPorts["payloads"]
    // Keyed by operation id like the real journal, so a repeated answer is a no-op.
    const appended = new Set<string>()
    const journal = {
        append: vi.fn(async (entry: { readonly operationId: string }) => {
            appended.add(entry.operationId)
            return { watermark: { seq: 9 }, disposition: "appended" as const }
        }),
        findByOperation: vi.fn(async (operationId: string) =>
            appended.has(operationId) ? ({ operationId } as never) : undefined,
        ),
        read: vi.fn(async () =>
            options.interrupted
                ? ([
                      { kind: "message", source: "tool", payloadRef: "ref:interruption", causation: { turnId: "turn-1" } },
                  ] as never[])
                : [],
        ),
    }
    const clineMessages = [{ ts: 1, type: "ask", ask: "followup", interactionId: TID, text: options.askText }]
    const messages = {
        clineMessages,
        addToClineMessages: vi.fn(async (row) => {
            clineMessages.push(row)
        }),
        updateClineMessage: vi.fn(async () => undefined),
        flushMessageUpdate: vi.fn(async () => undefined),
    } as unknown as RestoredToolDialogPorts["messages"]
    const initial = createInitialTaskState("task-1")
    const state = {
        ...initial,
        turn: {
            ...initial.turn,
            turnId: "turn-1",
            blocks: [
                {
                    blockId: TID,
                    phase: options.phase ?? "cancelled",
                    invocationRef: "ref:invocation",
                    ...(options.presentedCompletion
                        ? { presentedCompletion: { presentationRef: "presentation:completion", actionRules: [] } }
                        : {}),
                },
            ],
        },
    } as unknown as TaskState
    const input: TaskInput = { entryId: "entry-1", payloadRef: "sha256:input" }
    const resumption = {
        materialize: vi.fn(async () => input),
        materializeAnswer: vi.fn(async () => input),
        submit: vi.fn(async () => ({ kind: "accepted" }) as unknown as EventSubmissionResult),
    }
    const fallback: UnownedDialogContinuationPort & { readonly continue: ReturnType<typeof vi.fn> } = {
        accepts: vi.fn(() => options.fallbackAccepts ?? false),
        continue: vi.fn(async () => (options.fallbackAccepts ? ("continued" as const) : ("declined" as const))),
    }
    const publishRow = vi.fn(async () => undefined)
    const admitReply = vi.fn(options.admitReply ?? (async () => undefined))
    const continuation = new RestoredToolDialogContinuation(
        {
            state: () => state,
            payloads,
            journal,
            messages,
            nextPresentationId: () => 100,
            publishRow,
            ...(options.publishPostCommit ? { publishPostCommit: options.publishPostCommit } : {}),
            ...(options.reportBug ? { reportBug: options.reportBug } : {}),
            admitReply,
            ...(options.consumePlanSwitchToAct ? { consumePlanSwitchToAct: options.consumePlanSwitchToAct } : {}),
        },
        resumption,
        fallback,
    )
    const journaledResult = () => decodeTaskPayload<ToolResultEnvelope>(puts.at(-1) as never)
    return { continuation, journal, messages, resumption, fallback, journaledResult, publishRow, admitReply }
}

describe("RestoredToolDialogContinuation", () => {
    it("records automatic feedback as the paired answer, without admission or a user-authored row", async () => {
        const h = harness({ toolName: "ask_followup_question" })
        const resolution: UnownedDialogResolution = {
            interactionId: TID,
            kind: "followup",
            outcome: {
                actionId: "reply",
                origin: "timeout",
                draft: { text: "Continue autonomously", images: [], files: [] },
            },
        }
        expect(await h.continuation.continue(resolution)).toBe("continued")
        expect(h.journal.append).toHaveBeenCalledOnce()
        expect(h.admitReply).not.toHaveBeenCalled()
        expect(h.messages.addToClineMessages).not.toHaveBeenCalled()
        expect(h.journaledResult().blockId).toBe(TID)
        expect(h.journaledResult().failed).toBeUndefined()
        expect(h.resumption.materialize).toHaveBeenCalledWith({})
    })
    it("runs a restored ReportBug effect only before its first durable result", async () => {
        const reportBug = vi.fn(async () => true)
        const h = harness({
            toolName: "report_bug",
            reportBug,
            input: {
                title: "Provider failed",
                what_happened: "Request failed",
                steps_to_reproduce: "Send request",
                api_request_output: "safe output",
                additional_context: "context",
            },
        })
        const draft = createReportBugDraft(
            {
                title: "Provider failed",
                whatHappened: "Request failed",
                stepsToReproduce: "Send request",
                apiRequestOutput: "safe output",
                additionalContext: "context",
            },
            { providerAndModel: "test", operatingSystem: "test", systemInfo: "test", dlineVersion: "1.2.3" },
        )
        const resolution = {
            interactionId: TID,
            kind: "report_bug",
            outcome: { actionId: "approve" as const, selection: { values: reportBugDraftSelection(draft) } },
        }

        await expect(h.continuation.continue(resolution)).resolves.toBe("continued")
        await expect(h.continuation.continue(resolution)).resolves.toBe("continued")

        expect(reportBug).toHaveBeenCalledTimes(1)
        expect(h.journal.append).toHaveBeenCalledTimes(1)
        expect(h.resumption.submit).toHaveBeenCalledTimes(2)
    })

    it("passes the exact persisted ReportBug presentation to a restored cancellation", async () => {
        const reportBug = vi.fn(async () => true)
        const presentation = serializeReportBugDraft(
            createReportBugDraft(
                {
                    title: "Bug",
                    whatHappened: "Failed",
                    stepsToReproduce: "Send",
                    apiRequestOutput: "safe",
                    additionalContext: "",
                },
                { providerAndModel: "test", operatingSystem: "test", systemInfo: "test", dlineVersion: "1.2.3" },
                "SUP-ABCD-1234",
            ),
        )
        const h = harness({ toolName: "report_bug", reportBug })
        h.messages.clineMessages[0] = { ts: 1, type: "ask", ask: "report_bug", interactionId: TID, text: presentation }
        // A newer, unrelated report must not supply the ticket to discard.
        h.messages.clineMessages.push({ ts: 2, type: "ask", ask: "report_bug", interactionId: "other-report", text: "other" })
        const resolution = {
            interactionId: TID,
            kind: "report_bug",
            outcome: { actionId: "reject" as const },
        }

        await expect(h.continuation.continue(resolution)).resolves.toBe("continued")
        await expect(h.continuation.continue(resolution)).resolves.toBe("continued")

        expect(reportBug.mock.calls).toEqual([[resolution.outcome, presentation]])
        expect(h.journal.append).toHaveBeenCalledOnce()
    })

    it("records a restored follow-up answer as the tool's result and resumes once", async () => {
        const question = { question: "Which one?", options: ["OPTION_A", "OPTION_B"] }
        const h = harness({ toolName: "ask_followup_question", askText: JSON.stringify(question) })
        const resolution = {
            interactionId: TID,
            kind: "followup",
            outcome: { actionId: "reply" as const, draft: { text: "OPTION_B: DRAFT_NOTE", images: [], files: [] } },
        }

        expect(h.continuation.accepts(resolution)).toBe(true)
        await expect(h.continuation.continue(resolution)).resolves.toBe("continued")

        const result = h.journaledResult()
        expect(result).toMatchObject({ kind: "tool_result", blockId: TID })
        expect(result.content).toContain("OPTION_B: DRAFT_NOTE")
        expect(result.content).toContain("call_restored")
        expect(h.journal.append).toHaveBeenCalledWith(
            expect.objectContaining({ operationId: `tool.restored_result:turn-1:${TID}`, source: "tool" }),
        )
        expect(h.messages.updateClineMessage).toHaveBeenCalledWith(0, {
            text: JSON.stringify({ ...question, selected: "OPTION_B" }),
        })
        // The ask row is already on screen, so the picked option has to be pushed.
        expect(h.publishRow).toHaveBeenCalledWith(expect.objectContaining({ ts: 1, interactionId: TID }))
        expect(h.messages.addToClineMessages).toHaveBeenCalledWith(
            expect.objectContaining({ say: "user_feedback", text: "OPTION_B: DRAFT_NOTE" }),
        )
        expect(h.resumption.materialize).toHaveBeenCalledWith({})
        expect(h.resumption.submit).toHaveBeenCalledOnce()
        expect(h.fallback.continue).not.toHaveBeenCalled()
        // Nothing in the reply acted, so the result grants no authority.
        expect(h.admitReply).toHaveBeenCalledWith({ text: "OPTION_B: DRAFT_NOTE", images: [], files: [] })
        expect(result.feedbackInputRefs).toBeUndefined()
    })

    it("admits a structured restored reply naming a command, recording what acted and the authority it granted", async () => {
        const admitted = {
            payloadRef: "ref:admitted-reply",
            modelText: "EXPANDED_EXPLAIN_INSTRUCTIONS see [image]",
            document: undefined as unknown as SemanticInputDocument,
        }
        const h = harness({
            toolName: "ask_followup_question",
            askText: JSON.stringify({ question: "Q?", options: [] }),
            admitReply: async (reply) => ({ ...admitted, document: reply.semanticInput as SemanticInputDocument }),
        })
        const semanticInput: SemanticInputDocument = {
            schemaVersion: 1,
            parserVersion: "1.0.0",
            catalogRevision: "3",
            documentId: "doc-restored",
            rawText: "",
            nodes: [
                {
                    kind: "slash_command",
                    entityId: "explain",
                    commandId: "command.explain",
                    canonicalName: "explain-changes",
                    namespace: "cmd",
                    compositionMode: "composable",
                    state: "recognized",
                    sourceText: "/explain-changes",
                },
                { kind: "text", text: " see " },
                { kind: "image", entityId: "img", resourceId: "r-secret", displayName: "shot.png" },
            ],
            resources: [],
        }
        const resolution = {
            interactionId: TID,
            kind: "followup",
            outcome: {
                actionId: "reply" as const,
                draft: { text: "/explain-changes see [shot.png]", images: [], files: [], semanticInput },
            },
        }

        await expect(h.continuation.continue(resolution)).resolves.toBe("continued")

        // The document is what admission reads, so the structure is handed over whole.
        expect(h.admitReply).toHaveBeenCalledWith({ text: semanticInput.rawText, semanticInput })
        const result = h.journaledResult()
        expect(result.feedbackInputRefs).toEqual(["ref:admitted-reply"])
        expect(result.content).toContain("EXPANDED_EXPLAIN_INSTRUCTIONS see [image]")
        expect(result.content).not.toContain("/explain-changes")
        const row = (h.messages.addToClineMessages as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]
        expect(row).toMatchObject({
            say: "user_feedback",
            interactionId: `tool-feedback:${TID}`,
            text: "/explain-changes see [shot.png]",
            images: [],
            files: [],
            submittedInputs: [
                {
                    segments: [
                        // The reply is user input: its command ran.
                        { text: "/explain-changes", role: "command", active: true },
                        { text: " see ", role: "text", active: false },
                        { text: "[shot.png]", role: "resource", active: true },
                    ],
                },
            ],
        })
        expect(JSON.stringify(row)).not.toContain("r-secret")
        expect(h.resumption.submit).toHaveBeenCalledOnce()
    })

    it("leaves the restored dialog answerable when admission refuses the reply", async () => {
        const h = harness({
            toolName: "ask_followup_question",
            askText: JSON.stringify({ question: "Q?", options: [] }),
            admitReply: async () => {
                throw new Error("SemanticInputRejected")
            },
        })
        const resolution = {
            interactionId: TID,
            kind: "followup",
            outcome: { actionId: "reply" as const, draft: { text: "/cmd:reportbug froze", images: [], files: [] } },
        }

        await expect(h.continuation.continue(resolution)).resolves.toBe("failed")

        expect(h.journal.append).not.toHaveBeenCalled()
        expect(h.messages.addToClineMessages).not.toHaveBeenCalled()
        expect(h.resumption.submit).not.toHaveBeenCalled()
    })

    it("admits a reply once although the answer is prepared again before it continues", async () => {
        const h = harness({
            toolName: "ask_followup_question",
            askText: JSON.stringify({ question: "Q?", options: [] }),
            admitReply: async () => ({
                payloadRef: "ref:admitted-once",
                modelText: "EXPANDED_REPORT_BUG froze",
                document: undefined as unknown as SemanticInputDocument,
            }),
        })
        const resolution = {
            interactionId: TID,
            kind: "followup",
            outcome: { actionId: "reply" as const, draft: { text: "/cmd:reportbug froze", images: [], files: [] } },
        }

        // The interaction owner prepares first; `continue` prepares again before it resumes.
        await expect(h.continuation.prepare(resolution)).resolves.toBe(true)
        await expect(h.continuation.continue(resolution)).resolves.toBe("continued")

        expect(h.admitReply).toHaveBeenCalledOnce()
        expect(h.journal.append).toHaveBeenCalledOnce()
        expect(h.journaledResult().feedbackInputRefs).toEqual(["ref:admitted-once"])
    })

    it("answers a restored status Stop as the tool would instead of declining it", async () => {
        const h = harness({ toolName: "status_update" })
        const resolution = {
            interactionId: TID,
            kind: "status_acknowledgment",
            outcome: { actionId: "stop" as const, draft: { text: "STOP_DRAFT", images: [], files: [] } },
        }

        expect(h.continuation.accepts(resolution)).toBe(true)
        await expect(h.continuation.continue(resolution)).resolves.toBe("continued")

        expect(h.journaledResult().content).toContain("User chose to stop")
        expect(h.journaledResult().content).toContain("STOP_DRAFT")
    })

    it("submits the reply as new input when the interrupted tool already has its failed result", async () => {
        const h = harness({ toolName: "qna_respond", interrupted: true, fallbackAccepts: true })
        const resolution = {
            interactionId: TID,
            kind: "qna_response",
            outcome: { actionId: "reply" as const, draft: { text: "REPLY_AFTER_RESTORE", images: [], files: [] } },
        }

        expect(h.continuation.accepts(resolution)).toBe(true)
        await expect(h.continuation.prepare(resolution)).resolves.toBe(true)
        await expect(h.continuation.continue(resolution)).resolves.toBe("continued")

        // A second result for a settled call would be dropped or duplicated; the
        // reply has to travel as ordinary input, which also writes its own row.
        expect(h.fallback.continue).toHaveBeenCalledWith(resolution)
        expect(h.journal.append).not.toHaveBeenCalled()
        expect(h.messages.addToClineMessages).not.toHaveBeenCalled()
        expect(h.resumption.materialize).not.toHaveBeenCalled()
    })

    it("does not submit plan-owned restored feedback a second time through generic intake", async () => {
        const h = harness({ toolName: "qna_respond", interrupted: true, fallbackAccepts: true })
        const resolution: UnownedDialogResolution = {
            interactionId: TID,
            kind: "qna_response",
            outcome: {
                actionId: "reply",
                roundMaterialOwned: true,
                draft: { text: "ADMITTED_BODY", images: ["image"], files: [], admittedInputRef: "first-admission" },
            },
        }
        await expect(h.continuation.continue(resolution)).resolves.toBe("continued")
        expect(h.fallback.continue).not.toHaveBeenCalled()
        expect(h.resumption.materialize).toHaveBeenCalledWith({})
        expect(h.resumption.submit).toHaveBeenCalledOnce()
        expect(h.messages.addToClineMessages).toHaveBeenCalledOnce()
        expect(h.journal.append).not.toHaveBeenCalled()
    })

    // Termination keeps a shown completion answerable, so the failure it wrote
    // for the stopped block does not settle the call: the reply replaces it,
    // as dev restores a presented completion and commits its feedback as the result.
    it("records the reply to a completion kept open by termination as the call's result", async () => {
        const h = harness({
            toolName: "attempt_completion",
            interrupted: true,
            fallbackAccepts: true,
            presentedCompletion: true,
        })
        const resolution = {
            interactionId: TID,
            kind: "completion",
            outcome: { actionId: "reply" as const, draft: { text: "REPLY_TO_RESTORED_COMPLETION", images: [], files: [] } },
        }

        expect(h.continuation.accepts(resolution)).toBe(true)
        await expect(h.continuation.continue(resolution)).resolves.toBe("continued")

        expect(h.journaledResult()).toMatchObject({ kind: "tool_result", blockId: TID })
        expect(h.journaledResult().content).toContain("REPLY_TO_RESTORED_COMPLETION")
        expect(h.journal.append).toHaveBeenCalledWith(
            expect.objectContaining({ operationId: `tool.restored_result:turn-1:${TID}`, source: "tool" }),
        )
        expect(h.fallback.continue).not.toHaveBeenCalled()
        expect(h.resumption.materialize).toHaveBeenCalledWith({})
        expect(h.resumption.submit).toHaveBeenCalledOnce()
    })

    // Stopping keeps a follow-up and a status acknowledgment open with their
    // options and buttons, so the answer still settles the interrupted call.
    it.each([
        { toolName: "ask_followup_question", kind: "followup", actionId: "reply" as const, text: "OPTION_B: DRAFT_NOTE" },
        { toolName: "status_update", kind: "status_acknowledgment", actionId: "stop" as const, text: "STOP_DRAFT" },
    ])("records the answer to an interrupted $kind as the call's result", async ({ toolName, kind, actionId, text }) => {
        const h = harness({ toolName, interrupted: true, fallbackAccepts: true })
        const resolution = { interactionId: TID, kind, outcome: { actionId, draft: { text, images: [], files: [] } } }

        expect(h.continuation.accepts(resolution)).toBe(true)
        await expect(h.continuation.continue(resolution)).resolves.toBe("continued")

        expect(h.journaledResult()).toMatchObject({ kind: "tool_result", blockId: TID })
        expect(h.journaledResult().content).toContain(text)
        expect(h.journal.append).toHaveBeenCalledWith(
            expect.objectContaining({ operationId: `tool.restored_result:turn-1:${TID}`, source: "tool" }),
        )
        expect(h.fallback.continue).not.toHaveBeenCalled()
        expect(h.resumption.submit).toHaveBeenCalledOnce()
    })

    it("still resumes without new input when the generic path declines an interrupted tool's answer", async () => {
        const h = harness({ toolName: "qna_respond", interrupted: true })
        const resolution = {
            interactionId: TID,
            kind: "qna_response",
            outcome: { actionId: "stop" as const, draft: { text: "STOP_AFTER_RESTORE", images: [], files: [] } },
        }

        await expect(h.continuation.continue(resolution)).resolves.toBe("continued")

        expect(h.fallback.continue).not.toHaveBeenCalled()
        expect(h.journal.append).not.toHaveBeenCalled()
        expect(h.resumption.materialize).toHaveBeenCalledWith({})
        expect(h.resumption.submit).toHaveBeenCalledOnce()
    })

    it("keeps the acknowledgment wording for Acknowledge", async () => {
        const h = harness({ toolName: "status_update" })
        await h.continuation.continue({
            interactionId: TID,
            kind: "status_acknowledgment",
            outcome: { actionId: "acknowledge" as never, draft: { text: "ACK_DRAFT", images: [], files: [] } },
        })

        expect(h.journaledResult().content).toContain("User acknowledged")
        expect(h.journaledResult().content).toContain("ACK_DRAFT")
    })

    it("leaves dialogs that no restored tool block owns to the generic resume path", async () => {
        const live = harness({ toolName: "ask_followup_question", phase: "executing" })
        const resume = { interactionId: TID, kind: "followup", outcome: { actionId: "reply" as const } }
        await live.continuation.continue(resume)
        expect(live.fallback.continue).toHaveBeenCalledWith(resume)
        expect(live.journal.append).not.toHaveBeenCalled()

        const recovery = harness({ toolName: "ask_followup_question" })
        const interrupted = { interactionId: "interrupted:task:1", kind: "resume", outcome: { actionId: "resume" as const } }
        await recovery.continuation.continue(interrupted)
        expect(recovery.fallback.continue).toHaveBeenCalledWith(interrupted)
        expect(recovery.journal.append).not.toHaveBeenCalled()
    })

    describe("new_task", () => {
        const call = { task: "Finish the migration", context: "Carry the migration forward" }
        const approval = { interactionId: TID, kind: "new_task", outcome: { actionId: "approve" as const } }
        /** Stands in for the publisher: the source is consumed, then `beforeStart` runs. */
        const handingOff = () =>
            vi.fn(async (request: SuccessorHandoffRequest) => {
                await request.beforeStart?.()
                return "handed_off" as const
            })

        it("hands a restored approval off to the successor instead of resuming the source", async () => {
            const publishPostCommit = handingOff()
            const h = harness({ toolName: "new_task", input: call, publishPostCommit })

            expect(h.continuation.accepts(approval)).toBe(true)
            await expect(h.continuation.continue(approval)).resolves.toBe("continued")

            // The result is recorded once the handoff is accepted, before the successor starts.
            const result = h.journaledResult()
            expect(result).toMatchObject({ kind: "tool_result", blockId: TID })
            expect(result.content).not.toContain(NEW_TASK_FEEDBACK_CONTINUATION_MARKER)
            expect(publishPostCommit).toHaveBeenCalledWith({
                command: { turnId: "turn-1", dlineTid: TID, restoredDialog: true },
                directive: {
                    type: "start_successor_task",
                    task: call.task,
                    context: call.context,
                    functionId: "call_restored",
                    dlineTid: TID,
                },
                beforeStart: expect.any(Function),
            })
            expect(h.resumption.materialize).not.toHaveBeenCalled()
            expect(h.resumption.submit).not.toHaveBeenCalled()
            expect(h.messages.addToClineMessages).not.toHaveBeenCalled()
        })

        // Closing the window stops the task, which writes the interruption as the
        // waiting call's failed result; the restored dialog still answers the call.
        it("answers a handoff interrupted by a closed window as the call's result", async () => {
            const publishPostCommit = handingOff()
            const h = harness({ toolName: "new_task", input: call, publishPostCommit, interrupted: true, fallbackAccepts: true })

            await expect(h.continuation.continue(approval)).resolves.toBe("continued")

            expect(h.fallback.continue).not.toHaveBeenCalled()
            expect(h.journal.append).toHaveBeenCalledWith(
                expect.objectContaining({ operationId: `tool.restored_result:turn-1:${TID}`, source: "tool" }),
            )
            expect(publishPostCommit).toHaveBeenCalledOnce()
        })

        it("keeps the dialog answerable when the kernel refuses the handoff", async () => {
            const publishPostCommit = vi.fn(async () => "refused" as const)
            const h = harness({ toolName: "new_task", input: call, publishPostCommit })

            await expect(h.continuation.continue(approval)).resolves.toBe("failed")

            expect(h.journal.append).not.toHaveBeenCalled()
            expect(h.resumption.submit).not.toHaveBeenCalled()
        })

        // A refused approval must not leave a "created" result that a later answer
        // to the reopened dialog would find and treat as already settled.
        it("records a decline after a refused approval as the call's result", async () => {
            const publishPostCommit = vi.fn(async () => "refused" as const)
            const h = harness({ toolName: "new_task", input: call, publishPostCommit })
            const decline = {
                interactionId: TID,
                kind: "new_task",
                outcome: { actionId: "reject" as const, draft: { text: "Stay here", images: [], files: [] } },
            }

            await expect(h.continuation.continue(approval)).resolves.toBe("failed")
            await expect(h.continuation.continue(decline)).resolves.toBe("continued")

            expect(h.journal.append).toHaveBeenCalledOnce()
            const result = h.journaledResult()
            expect(result.content).toContain(NEW_TASK_FEEDBACK_CONTINUATION_MARKER)
            expect(result.content).toContain("Stay here")
            expect(publishPostCommit).toHaveBeenCalledOnce()
            expect(h.resumption.submit).toHaveBeenCalledOnce()
        })

        it("records nothing for an approval it cannot hand off", async () => {
            const h = harness({ toolName: "new_task", input: call })

            await expect(h.continuation.prepare(approval)).resolves.toBe(false)
            await expect(h.continuation.continue(approval)).resolves.toBe("failed")

            expect(h.journal.append).not.toHaveBeenCalled()
            expect(h.resumption.submit).not.toHaveBeenCalled()
        })

        it("answers a restored decline in the source with the feedback marker and resumes", async () => {
            const publishPostCommit = handingOff()
            const h = harness({ toolName: "new_task", input: call, publishPostCommit })
            const decline = {
                interactionId: TID,
                kind: "new_task",
                outcome: { actionId: "reject" as const, draft: { text: "Keep it here", images: [], files: [] } },
            }

            await expect(h.continuation.continue(decline)).resolves.toBe("continued")

            const result = h.journaledResult()
            expect(result.content).toContain(NEW_TASK_FEEDBACK_CONTINUATION_MARKER)
            expect(result.content).toContain("Keep it here")
            expect(publishPostCommit).not.toHaveBeenCalled()
            expect(h.messages.addToClineMessages).toHaveBeenCalledWith(
                expect.objectContaining({ say: "user_feedback", text: "Keep it here" }),
            )
            expect(h.resumption.materialize).toHaveBeenCalledWith({})
            expect(h.resumption.submit).toHaveBeenCalledOnce()
        })
    })

    it("matches an option only as the whole answer or its prefix", () => {
        const options = ["A", "A long"]
        expect(selectedFollowupOption(options, "A")).toBe("A")
        expect(selectedFollowupOption(options, "A long: note")).toBe("A long")
        expect(selectedFollowupOption(options, "Another")).toBeUndefined()
        expect(selectedFollowupOption(options, undefined)).toBeUndefined()
    })

    it("records planSwitchToAct without a user_feedback row for an empty Plan -> Act answer on a restored make_plan dialog", async () => {
        let switched = true
        const consumePlanSwitchToAct = vi.fn(() => {
            const current = switched
            switched = false
            return current
        })
        const h = harness({ toolName: "make_plan", consumePlanSwitchToAct })
        const resolution: UnownedDialogResolution = {
            interactionId: TID,
            kind: "make_plan",
            outcome: { actionId: "reply", draft: { text: "", images: [], files: [] } },
        }

        await expect(h.continuation.continue(resolution)).resolves.toBe("continued")

        expect(consumePlanSwitchToAct).toHaveBeenCalledOnce()
        expect(h.journal.append).toHaveBeenCalledOnce()
        expect(h.journaledResult().content).toContain(
            "[The user has switched to ACT MODE, so you may now proceed with the task.]",
        )
        expect(h.messages.addToClineMessages).not.toHaveBeenCalled()
        expect(h.resumption.materialize).toHaveBeenCalledWith({})
        expect(h.resumption.submit).toHaveBeenCalledOnce()
    })
})

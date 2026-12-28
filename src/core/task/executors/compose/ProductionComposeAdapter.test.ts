import { describe, expect, it, vi } from "vitest"
import { serializeDurableToolResult } from "../../DurableToolResult"
import type { RoundMaterialPlan, TaskState } from "../../kernel"
import { createInitialTaskState } from "../../kernel"
import { TurnContinuationRenderer } from "../../session/TurnContinuationRenderer"
import type { TaskPayloadStore } from "../../stores/contracts"
import { InMemoryConversationJournal, InMemoryTaskPayloadStore } from "../../stores/InMemoryRuntimeStores"
import { decodeTaskPayload, encodeTaskPayload } from "../../stores/payload/TaskPayloadCodec"
import type { ProviderDraftEnvelope, UserInputEnvelope } from "../../stores/payload/TaskPayloadEnvelopes"
import { JournalConversationView } from "../provider/service/JournalConversationView"
import { ProviderJournalMessageMaterializer } from "../provider/service/ProviderJournalMessageMaterializer"
import { LIFECYCLE_ROUND_SETTLED, ProductionComposeAdapter, type TurnContinuationInput } from "./ProductionComposeAdapter"

/** Minimal payload store: content-addressing is irrelevant to round composition. */
function payloadStore(): TaskPayloadStore & { contents: Map<string, Uint8Array> } {
    const contents = new Map<string, Uint8Array>()
    return {
        contents,
        async put(payload) {
            const ref = `ref-${contents.size + 1}`
            contents.set(ref, payload)
            return ref
        },
        async read(payloadRef) {
            const payload = contents.get(payloadRef)
            if (!payload) throw new Error(`MissingPayload:${payloadRef}`)
            return payload
        },
    }
}

/** A state holding one admitted entry, which every composed round needs. */
function stateWithEntry(payloadRef: string): TaskState {
    const base = createInitialTaskState("task-1")
    return {
        ...base,
        intake: {
            ...base.intake,
            queued: [
                {
                    entryId: "entry-1",
                    payloadRef,
                    source: "user",
                    mode: "queued",
                    sequence: 1,
                    state: "accepted",
                },
            ],
        },
    }
}

async function journaledKinds(journal: InMemoryConversationJournal, store: ReturnType<typeof payloadStore>) {
    const projection = await journal.project()
    return projection.visibleMessages.map((entry) => {
        const payload = entry.payloadRef ? store.contents.get(entry.payloadRef) : undefined
        return payload ? (decodeTaskPayload(payload) as { kind: string }).kind : "unknown"
    })
}

describe("ProductionComposeAdapter background results", () => {
    it("keeps retained steering order and preserves per-input authority in model-only projections", async () => {
        const store = payloadStore()
        const journal = new InMemoryConversationJournal()
        const a = await store.put(
            encodeTaskPayload({
                kind: "user_input",
                text: "raw A",
                admittedText: "expanded A",
                explicitInstructions: [{ token: "A" }],
            }),
        )
        const b = await store.put(
            encodeTaskPayload({
                kind: "user_input",
                text: "raw B",
                admittedText: "expanded B",
                explicitInstructions: [{ token: "B" }],
            }),
        )
        const base = createInitialTaskState("task-1")
        const delivery = {
            deliveryId: "queue:tool_round:compose-1",
            point: "tool_round" as const,
            ownerId: "compose-1",
            generation: 0,
        }
        const state: TaskState = {
            ...base,
            intake: {
                ...base.intake,
                queued: [
                    {
                        entryId: "a",
                        payloadRef: a,
                        source: "user",
                        mode: "steering",
                        sequence: 1,
                        state: "reserved",
                        queue: { editing: false, delivery },
                    },
                    {
                        entryId: "b",
                        payloadRef: b,
                        source: "user",
                        mode: "steering",
                        sequence: 0,
                        state: "reserved",
                        queue: { editing: false, delivery },
                    },
                ],
            },
        }
        const adapter = new ProductionComposeAdapter({ payloads: store, journal, readState: () => state })
        const result = await adapter.compose({
            admittedEntryIds: ["b", "a"],
            queueDelivery: delivery,
            signal: new AbortController().signal,
        })
        if (!("draftRef" in result)) throw new Error("Missing provider draft")
        const draft = decodeTaskPayload<{ inputPayloadRefs: string[] }>(await store.read(result.draftRef))
        const payloads = await Promise.all(
            draft.inputPayloadRefs.map(async (ref) =>
                decodeTaskPayload<{ text: string; admittedText: string; explicitInstructions: unknown[] }>(await store.read(ref)),
            ),
        )
        expect(payloads.map((payload) => payload.text)).toEqual(["raw B", "raw A"])
        expect(payloads.map((payload) => payload.explicitInstructions)).toEqual([[{ token: "B" }], [{ token: "A" }]])
        expect(payloads.map((payload) => payload.admittedText)).toEqual(["expanded B", "expanded A"])
        expect(decodeTaskPayload<{ admittedText: string }>(await store.read(b)).admittedText).toBe("expanded B")
        const staged = (await journal.project()).visibleMessages[0]
        const batch = decodeTaskPayload<{ admittedText: string; retainedInputBatch: { entries: unknown[] } }>(
            await store.read(staged.payloadRef!),
        )
        expect(batch.admittedText).toContain("sent by the user while work was in progress")
        expect(batch.admittedText.indexOf("expanded B")).toBeLessThan(batch.admittedText.indexOf("expanded A"))
        expect(batch.retainedInputBatch.entries).toHaveLength(2)
        expect(result.queueJournalReceipt?.deliveryId).toBe(delivery.deliveryId)
    })

    it("carries accepted queue response lifecycle and authority without appending its model text twice", async () => {
        const store = payloadStore()
        const journal = new InMemoryConversationJournal()
        const ref = await store.put(
            encodeTaskPayload({
                kind: "user_input",
                text: "/compact audit",
                admittedText: "",
                lifecycle: { commandId: "command.compact", premessage: "audit" },
            }),
        )
        const settleBeforeRound = vi.fn(async () => ({ kind: "ready" as const }))
        const adapter = new ProductionComposeAdapter({
            payloads: store,
            journal,
            readState: () => createInitialTaskState("task-1"),
            compactionBarrier: { settleBeforeRound },
        })
        const result = await adapter.compose({
            admittedEntryIds: [],
            respondedQueue: { deliveryId: "response-1", mode: "queued", entries: [{ entryId: "a", payloadRef: ref }] },
            signal: new AbortController().signal,
        })
        expect(settleBeforeRound).toHaveBeenCalledWith(
            expect.objectContaining({ lifecycle: [{ commandId: "command.compact", premessage: "audit" }] }),
        )
        expect(await journaledKinds(journal, store)).toEqual([])
        if (!("draftRef" in result)) throw new Error("Missing provider draft")
        expect(decodeTaskPayload<{ inputPayloadRefs: string[] }>(await store.read(result.draftRef)).inputPayloadRefs).toEqual([
            ref,
        ])
    })
    it("composes without a background producer dependency, as a headless assembly does", async () => {
        const store = payloadStore()
        const journal = new InMemoryConversationJournal()
        const entryRef = await store.put(encodeTaskPayload({ kind: "user_input", text: "headless" }))
        const state = stateWithEntry(entryRef)
        const adapter = new ProductionComposeAdapter({ payloads: store, journal, readState: () => state })

        const result = await adapter.compose({ admittedEntryIds: ["entry-1"], signal: new AbortController().signal })

        expect("draftRef" in result && result.draftRef).toBeTruthy()
        expect(await journaledKinds(journal, store)).toEqual(["user_input"])
    })

    it("hands the barrier the lifecycle command an admitted input carries", async () => {
        const store = payloadStore()
        const journal = new InMemoryConversationJournal()
        const entryRef = await store.put(
            encodeTaskPayload({
                kind: "user_input",
                text: "/compact keep the audit",
                lifecycle: { commandId: "command.compact", premessage: "keep the audit" },
            }),
        )
        const state = stateWithEntry(entryRef)
        const seen: unknown[] = []
        const adapter = new ProductionComposeAdapter({
            payloads: store,
            journal,
            readState: () => state,
            compactionBarrier: {
                settleBeforeRound: async (input) => {
                    seen.push(input.lifecycle)
                    return { kind: "ready" }
                },
            },
        })

        await adapter.compose({ admittedEntryIds: ["entry-1"], signal: new AbortController().signal })

        expect(seen).toEqual([[{ commandId: "command.compact", premessage: "keep the audit" }]])
    })

    it("gives the round up without drafting or journaling anything when the barrier withdraws it", async () => {
        const store = payloadStore()
        const journal = new InMemoryConversationJournal()
        const entryRef = await store.put(encodeTaskPayload({ kind: "user_input", text: "/compact" }))
        const state = stateWithEntry(entryRef)
        const adapter = new ProductionComposeAdapter({
            payloads: store,
            journal,
            readState: () => state,
            compactionBarrier: {
                settleBeforeRound: async () => ({ kind: "withdrawn", reason: "manual_compaction_withdrawn" }),
            },
        })

        const result = await adapter.compose({ admittedEntryIds: ["entry-1"], signal: new AbortController().signal })

        expect(result).toEqual({ withdrawn: { reason: "manual_compaction_withdrawn" } })
        expect(await journaledKinds(journal, store)).toEqual([])
    })

    // A bare `/compact` asked for a smaller context and nothing else; going on
    // to the provider sent an empty message the model could only guess at.
    describe("a round that only carried a lifecycle command", () => {
        async function composeAfterCompaction(
            admittedText: string,
            attached: { readonly images?: string[]; readonly context?: string } = {},
            readiness: { readonly kind: "ready"; readonly manualCompacted?: boolean } = { kind: "ready" },
        ) {
            const store = payloadStore()
            const journal = new InMemoryConversationJournal()
            const entryRef = await store.put(
                encodeTaskPayload({
                    kind: "user_input",
                    text: `/compact keep the audit ${admittedText}`.trim(),
                    admittedText,
                    lifecycle: { commandId: "command.compact", premessage: "keep the audit" },
                    ...attached,
                }),
            )
            const state = stateWithEntry(entryRef)
            const settleBeforeRound = vi.fn(async () => readiness)
            const adapter = new ProductionComposeAdapter({
                payloads: store,
                journal,
                readState: () => state,
                compactionBarrier: { settleBeforeRound },
            })
            const result = await adapter.compose({ admittedEntryIds: ["entry-1"], signal: new AbortController().signal })
            return { result, settleBeforeRound, kinds: await journaledKinds(journal, store) }
        }

        it("settles without a request once the barrier carried the command out", async () => {
            const composed = await composeAfterCompaction("")

            expect(composed.settleBeforeRound).toHaveBeenCalledOnce()
            expect(composed.result).toEqual({ withdrawn: { reason: LIFECYCLE_ROUND_SETTLED, carriedOut: true } })
            expect(composed.kinds).toEqual([])
        })

        // A manual `/compact` summarized the conversation so the task could go
        // on. Settling the round there left the task waiting for a new prompt.
        it("goes on from a manual compaction the barrier landed", async () => {
            const composed = await composeAfterCompaction("", {}, { kind: "ready", manualCompacted: true })

            expect("draftRef" in composed.result).toBe(true)
            expect(composed.kinds).toEqual(["user_input"])
        })

        it("still sends an image the user attached beside the command", async () => {
            const composed = await composeAfterCompaction("", { images: ["data:image/png;base64,AAAA"] })

            expect("draftRef" in composed.result).toBe(true)
            expect(composed.kinds).toEqual(["user_input"])
        })

        it("still sends what the user typed beside the command", async () => {
            const composed = await composeAfterCompaction("then summarize the API")

            expect("draftRef" in composed.result).toBe(true)
            expect(composed.kinds).toEqual(["user_input"])
        })

        it("still resumes the turn when the input carries resume context beside the command", async () => {
            const composed = await composeAfterCompaction("", { context: "[TASK RESUMPTION] The task was interrupted." })

            expect("draftRef" in composed.result).toBe(true)
            expect(composed.kinds).toEqual(["user_input"])
        })
    })
})

describe("ProductionComposeAdapter frozen retained material", () => {
    async function fixture(point: "tool_round" | "turn_end", mixed = false) {
        const store = new InMemoryTaskPayloadStore()
        const journal = new InMemoryConversationJournal()
        const resources = {
            readBytes: vi.fn(async (ref: { readonly mediaType: string }) => ({
                ok: true as const,
                value: {
                    record: { mediaType: ref.mediaType },
                    bytes: Buffer.from(ref.mediaType === "image/png" ? "retained pixels" : "retained file"),
                },
            })),
        }
        const view = new JournalConversationView(journal, new ProviderJournalMessageMaterializer(store, resources))
        const resource = {
            kind: "resource" as const,
            entityId: "image",
            nodeKind: "image" as const,
            displayName: "retained.png",
            ref: {
                resourceId: "00000000-0000-4000-8000-000000000001",
                expectedContentHash: "a".repeat(64),
                mediaType: "image/png",
                byteLength: 15,
                owner: { kind: "task" as const, taskId: "task-1" },
                generation: 1,
            },
        }
        const file = {
            ...resource,
            entityId: "file",
            nodeKind: "file" as const,
            displayName: "retained.bin",
            ref: {
                ...resource.ref,
                resourceId: "00000000-0000-4000-8000-000000000002",
                mediaType: "application/octet-stream",
                byteLength: 13,
            },
        }
        const originals: UserInputEnvelope[] = [
            {
                kind: "user_input",
                text: "raw FIRST",
                admittedText: "FIRST [image] END_FIRST",
                admittedParts: [{ kind: "text", text: "FIRST " }, resource, { kind: "text", text: " END_FIRST" }],
            },
            {
                kind: "user_input",
                text: "raw SECOND",
                admittedText: "SECOND [file] END_SECOND",
                admittedParts: [{ kind: "text", text: "SECOND " }, file, { kind: "text", text: " END_SECOND" }],
            },
        ]
        const refs = await Promise.all(originals.map((payload) => store.put(encodeTaskPayload(payload))))
        // Acceptance identities, not content-addressed refs, select this delivery.
        const delivered = refs.map((payloadRef, index) => ({ entryId: `retained-${index}`, payloadRef }))
        const withheldRef = await store.put(encodeTaskPayload({ kind: "user_input", text: "WITHHELD_QUEUED" }))
        const delivery = { deliveryId: `delivery-${point}`, point, ownerId: "compose", generation: 0 }
        const base = createInitialTaskState("task-1")
        const state: TaskState = {
            ...base,
            intake: {
                ...base.intake,
                queued: [
                    // Deliberately opposite to the accepted delivery's order.
                    ...[...delivered].reverse().map((entry, index) => ({
                        ...entry,
                        source: "user" as const,
                        mode: point === "tool_round" ? ("steering" as const) : ("queued" as const),
                        sequence: 1 - index,
                        acceptedRevision: 3,
                        state: point === "tool_round" ? ("reserved" as const) : ("consumed" as const),
                        queue: { editing: false, ...(point === "tool_round" ? { delivery } : {}) },
                    })),
                    {
                        entryId: "withheld",
                        payloadRef: withheldRef,
                        source: "user",
                        mode: "queued",
                        sequence: 2,
                        state: "accepted",
                        queue: { editing: false },
                    },
                ],
            },
        }
        const approvalRef = await store.put(
            encodeTaskPayload({ kind: "dialog_draft", text: "APPROVAL_BODY", images: [], files: [], roundMaterialOwned: true }),
        )
        const ordinaryRef = await store.put(encodeTaskPayload({ kind: "user_input", text: "ORDINARY_BODY" }))
        const plan: RoundMaterialPlan = {
            id: "round-material:compose",
            frozenRevision: 6,
            notices: [{ id: "exit", kind: "away_exited", revision: 2, reason: "stopped" }],
            inputs: [
                ...(mixed ? [{ id: "approval", payloadRef: approvalRef, revision: 1, source: "approval" as const }] : []),
                ...delivered.map((entry) => ({
                    ...entry,
                    id: `intake:${entry.entryId}`,
                    revision: 3,
                    source: "intake" as const,
                })),
                ...(mixed ? [{ id: "ordinary", payloadRef: ordinaryRef, revision: 4, source: "intake" as const }] : []),
            ],
        }
        const invocationRef = await store.put(
            encodeTaskPayload({
                kind: "tool_invocation",
                toolName: "read_file",
                input: {},
                functionId: "call",
                dlineTid: "block",
            }),
        )
        const terminalResult = {
            type: "tool_result" as const,
            function_id: "call",
            dline_tid: "block",
            content: [{ type: "text" as const, text: "COMPLETE_TOOL_RESULT\nTAIL" }],
        }
        await journal.append({
            operationId: "tool.result:block",
            source: "tool",
            causation: { turnId: "previous" },
            payloadRef: await store.put(
                encodeTaskPayload({ kind: "tool_result", blockId: "block", content: serializeDurableToolResult(terminalResult) }),
            ),
        })
        const feedbackRef =
            point === "turn_end"
                ? await store.put(
                      encodeTaskPayload({
                          kind: "dialog_draft",
                          roundMaterialOwned: true,
                          text: "FIRST SECOND",
                          images: [],
                          files: [],
                      }),
                  )
                : approvalRef
        const options = {
            payloads: store,
            journal,
            readState: () => state,
            environment: { render: async () => ({ text: "ENVIRONMENT" }) },
        }
        const input = {
            admittedEntryIds: point === "tool_round" ? delivered.map((entry) => entry.entryId) : [],
            ...(point === "tool_round"
                ? { queueDelivery: delivery }
                : { respondedQueue: { deliveryId: delivery.deliveryId, mode: "queued" as const, entries: delivered } }),
            toolTerminals: {
                turnId: "previous",
                blocks: [{ blockId: "block", phase: "completed" as const, invocationRef, approvalFeedbackRef: feedbackRef }],
            },
            signal: new AbortController().signal,
            composeCommandId: "compose",
            freezeMaterial: async () => plan,
        }
        return { store, journal, view, resources, originals, refs, delivered, delivery, options, input, plan, terminalResult }
    }

    it.each([
        "tool_round",
        "turn_end",
    ] as const)("projects retained guidance once with ordered bodies and resources (%s)", async (point) => {
        const h = await fixture(point)
        const result = await new ProductionComposeAdapter(h.options).compose(h.input)
        if (!("draftRef" in result)) throw new Error("Expected a frozen draft")
        const draft = decodeTaskPayload<ProviderDraftEnvelope>(await h.store.read(result.draftRef))
        const entries = (await h.view.entries(draft.journalThrough)).filter((entry) => entry.messages.length > 0)
        const messages = entries.flatMap((entry) => [...entry.messages])
        const blocks = messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []))
        const text = blocks
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("\n")
        expect(text.match(/sent by the user while work was in progress/g)).toHaveLength(1)
        expect(text.match(/FIRST /g)).toHaveLength(1)
        expect(text.match(/END_FIRST/g)).toHaveLength(1)
        expect(text.match(/SECOND /g)).toHaveLength(1)
        expect(text.match(/END_SECOND/g)).toHaveLength(1)
        expect(text.indexOf("FIRST ")).toBeLessThan(text.indexOf("<image_ref "))
        expect(text.indexOf("<image_ref ")).toBeLessThan(text.indexOf(" END_FIRST"))
        expect(text.indexOf("END_FIRST")).toBeLessThan(text.indexOf("SECOND"))
        expect(text.indexOf("SECOND ")).toBeLessThan(text.indexOf("<attached_resource "))
        expect(text.indexOf("<attached_resource ")).toBeLessThan(text.indexOf(" END_SECOND"))
        expect(text.indexOf("END_SECOND")).toBeLessThan(text.indexOf("ENVIRONMENT"))
        expect(text).toContain(Buffer.from("retained file").toString("base64"))
        expect(text).not.toContain("WITHHELD_QUEUED")
        expect(blocks.filter((block) => block.type === "image")).toEqual([
            {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: Buffer.from("retained pixels").toString("base64") },
            },
        ])
        expect(h.resources.readBytes.mock.calls.map(([ref]) => ref.mediaType)).toEqual(["image/png", "application/octet-stream"])
        expect(blocks.filter((block) => block.type === "tool_result")).toEqual([h.terminalResult])
        expect(entries[0].kind).toBe("tool_terminal_manifest")
        expect(draft.inputPayloadRefs).toEqual(h.refs)
        for (const [index, ref] of h.refs.entries())
            expect(decodeTaskPayload(await h.store.read(ref))).toEqual(h.originals[index])
    })

    it("keeps approval ownership, notices and ordinary inputs around a retained batch", async () => {
        const h = await fixture("turn_end", true)
        const result = await new ProductionComposeAdapter(h.options).compose(h.input)
        if (!("draftRef" in result)) throw new Error("Expected a frozen draft")
        const entries = (await h.view.entries()).filter((entry) => entry.messages.length > 0)
        const text = entries.map((entry) => JSON.stringify(entry.messages)).join("\n")
        expect(text.match(/sent by the user while work was in progress/g)).toHaveLength(1)
        expect(text.match(/APPROVAL_BODY/g)).toHaveLength(1)
        expect(text.match(/ORDINARY_BODY/g)).toHaveLength(1)
        expect(entries.map((entry) => entry.kind)).toEqual([
            "tool_terminal_manifest",
            "round_material_input",
            "round_notice",
            "round_material_input",
            "round_material_input",
            "environment_details",
        ])
        expect(text.indexOf("APPROVAL_BODY")).toBeLessThan(text.indexOf("FIRST "))
        expect(text.indexOf("SECOND")).toBeLessThan(text.indexOf("ORDINARY_BODY"))
        expect(entries[0].messages[0].content).toEqual([h.terminalResult])
    })

    it.each([
        "tool_round",
        "turn_end",
    ] as const)("keeps resources and guidance when notices and ordinary material split the batch (%s)", async (point) => {
        const h = await fixture(point, true)
        const plan: RoundMaterialPlan = {
            ...h.plan,
            inputs: h.plan.inputs.map((input) => (input.entryId === h.delivered[1].entryId ? { ...input, revision: 5 } : input)),
            notices: [...h.plan.notices, { id: "between", kind: "away_exited", revision: 4, reason: "user_returned" }],
        }
        const result = await new ProductionComposeAdapter(h.options).compose({ ...h.input, freezeMaterial: async () => plan })
        if (!("draftRef" in result)) throw new Error("Expected a frozen draft")
        const entries = (await h.view.entries()).filter((entry) => entry.messages.length > 0)
        expect(entries.map((entry) => entry.kind)).toEqual([
            "tool_terminal_manifest",
            "round_material_input",
            "round_notice",
            "round_material_input",
            "round_notice",
            "round_material_input",
            "round_material_input",
            "environment_details",
        ])
        expect(JSON.stringify(entries[3].messages)).toContain("FIRST ")
        expect(JSON.stringify(entries[5].messages)).toContain("ORDINARY_BODY")
        expect(JSON.stringify(entries[6].messages)).toContain("SECOND ")
        const rendered = JSON.stringify(entries.flatMap((entry) => [...entry.messages]))
        expect(rendered.match(/sent by the user while work was in progress/g)).toHaveLength(1)
        expect(rendered.match(/END_FIRST/g)).toHaveLength(1)
        expect(rendered.match(/END_SECOND/g)).toHaveLength(1)
        expect(rendered.match(/APPROVAL_BODY/g)).toHaveLength(1)
        expect(h.resources.readBytes.mock.calls.map(([ref]) => ref.mediaType)).toEqual(["image/png", "application/octet-stream"])
        expect(entries[0].messages[0].content).toEqual([h.terminalResult])
    })

    it.each([
        "tool_round",
        "turn_end",
    ] as const)("recovers the same retained receipt and frozen projection without new journal writes (%s)", async (point) => {
        const h = await fixture(point)
        const first = await new ProductionComposeAdapter(h.options).compose(h.input)
        if (!("draftRef" in first)) throw new Error("Expected a frozen draft")
        const draft = decodeTaskPayload<ProviderDraftEnvelope>(await h.store.read(first.draftRef))
        const staged = (await h.journal.findByOperation(`intake.retained:${h.delivery.deliveryId}`))!
        const prepared = (await h.journal.findByOperation("compose.prepared:compose"))!
        const material = (await h.journal.read()).find((entry) => entry.operationId.startsWith("material:"))!
        expect(first.queueJournalReceipt).toEqual(
            point === "tool_round"
                ? { deliveryId: h.delivery.deliveryId, entries: h.delivered, journalWatermark: staged.watermark }
                : undefined,
        )
        expect(staged.watermark.seq).toBeLessThan(material.watermark.seq)
        expect(draft.journalThrough).toEqual(prepared.watermark)
        const frozen = await h.view.messages(draft.journalThrough)
        await h.journal.append({
            operationId: "later-input",
            source: "intake",
            payloadRef: await h.store.put(encodeTaskPayload({ kind: "user_input", text: "LATER_INPUT" })),
        })
        const before = await h.journal.read()
        const recovered = await new ProductionComposeAdapter(h.options).compose(h.input)
        expect(recovered).toEqual(first)
        expect(await h.journal.read()).toEqual(before)
        const reopened = new JournalConversationView(h.journal, new ProviderJournalMessageMaterializer(h.store, h.resources))
        const restored = await reopened.messages(draft.journalThrough)
        expect(restored.map(({ ts: _ts, ...message }) => message)).toEqual(frozen.map(({ ts: _ts, ...message }) => message))
        const recoveredText = JSON.stringify(restored)
        expect(recoveredText.match(/sent by the user while work was in progress/g)).toHaveLength(1)
        expect(recoveredText).not.toContain("LATER_INPUT")
        expect(JSON.stringify(await reopened.messages())).toContain("LATER_INPUT")
        expect(JSON.stringify(frozen).match(/sent by the user while work was in progress/g)).toHaveLength(1)
    })

    it("acknowledges the environment after the round is prepared and reuses it on replay", async () => {
        const h = await fixture("tool_round")
        const confirmed: string[] = []
        let text = "FIRST_ENV"
        const adapter = new ProductionComposeAdapter({
            ...h.options,
            environment: {
                render: async () => {
                    const rendered = text
                    return { text: rendered, reminder: `Review ${rendered}`, acknowledge: () => confirmed.push(rendered) }
                },
            },
        })
        const first = await adapter.compose(h.input)
        expect(first).toHaveProperty("draftRef")
        expect(confirmed).toEqual(["FIRST_ENV"])
        text = "LATER_ENV"
        expect(await adapter.compose(h.input)).toEqual(first)
        expect(confirmed).toEqual(["FIRST_ENV"])
        const reopened = new JournalConversationView(h.journal, new ProviderJournalMessageMaterializer(h.store, h.resources))
        const messages = await reopened.providerMessages()
        expect(messages.at(-1)?.content).toEqual([
            { type: "text", text: "FIRST_ENV" },
            { type: "text", text: "Review FIRST_ENV" },
        ])
        expect(JSON.stringify(messages)).not.toContain("LATER_ENV")
    })

    it("freezes only the replacement environment and directory when admission compacts", async () => {
        const h = await fixture("tool_round")
        const confirmed: string[] = []
        let cwd = "/first"
        const adapter = new ProductionComposeAdapter({
            ...h.options,
            environment: {
                render: async () => {
                    const selected = cwd
                    return {
                        text: selected,
                        reminder: `Review ${selected}`,
                        workingDirectory: selected,
                        acknowledge: () => confirmed.push(selected),
                    }
                },
            },
            contextWindowGuard: {
                admit: async ({ afterCompaction }) => {
                    cwd = "/next"
                    const environment = await afterCompaction!()
                    cwd = "/later"
                    return { kind: "ready", environment }
                },
            },
        })
        const first = await adapter.compose(h.input)
        if (!("draftRef" in first)) throw new Error("Expected a frozen draft")
        const draft = decodeTaskPayload<ProviderDraftEnvelope>(await h.store.read(first.draftRef))
        expect(draft.workingDirectory).toBe("/next")
        expect(await adapter.compose(h.input)).toEqual(first)
        expect(confirmed).toEqual(["/next"])
        const messages = await h.view.messages()
        expect(messages.at(-1)?.content).toEqual([
            { type: "text", text: "/next" },
            { type: "text", text: "Review /next" },
        ])
        expect(JSON.stringify(messages)).not.toContain("/first")
    })

    it("retracts all retained material after request admission refuses the prepared draft", async () => {
        const h = await fixture("tool_round")
        const acknowledge = vi.fn()
        const adapter = new ProductionComposeAdapter({
            ...h.options,
            environment: { render: async () => ({ text: "ENVIRONMENT", acknowledge }) },
            contextWindowGuard: { admit: async () => ({ kind: "failed" as const, reason: "context-full" }) },
        })
        expect(await adapter.compose(h.input)).toEqual({ failed: { kind: "failed", reason: "context-full" } })
        expect(acknowledge).not.toHaveBeenCalled()
        expect(await adapter.rollbackRetainedQueue(h.input)).toBe("released")
        const entries = (await h.view.entries()).filter((entry) => entry.messages.length > 0)
        expect(entries.map((entry) => entry.kind)).toEqual(["tool_terminal_manifest"])
        expect(entries[0].messages[0].content).toEqual([h.terminalResult])
        expect(await h.journal.findByOperation("compose.prepared:compose")).toBeUndefined()
    })
})

describe("ProductionComposeAdapter draft", () => {
    it("records the journal position the round was composed through, not the visible payloads", async () => {
        const store = payloadStore()
        const journal = new InMemoryConversationJournal()
        for (let turn = 1; turn <= 20; turn++) {
            await journal.append({
                operationId: `history:${turn}`,
                payloadRef: await store.put(encodeTaskPayload({ kind: "user_input", text: `turn ${turn}` })),
                source: "intake",
            })
        }
        const entryRef = await store.put(encodeTaskPayload({ kind: "user_input", text: "latest" }))
        const state = stateWithEntry(entryRef)
        const adapter = new ProductionComposeAdapter({
            payloads: store,
            journal,
            readState: () => state,
            environment: { render: async () => ({ text: "", reminder: "Review work" }) },
        })

        const result = await adapter.compose({ admittedEntryIds: ["entry-1"], signal: new AbortController().signal })

        if (!("draftRef" in result)) throw new Error("expected a draft")
        const draft = decodeTaskPayload(await store.read(result.draftRef)) as Record<string, unknown>
        // A reminder still reaches the model when the environment has no delta.
        const view = new JournalConversationView(journal, new ProviderJournalMessageMaterializer(store))
        expect((await view.messages()).at(-1)?.content).toEqual([{ type: "text", text: "Review work" }])
        expect(draft.journalThrough).toEqual(journal.watermark())
        expect(journal.watermark()).toEqual({ seq: 22 })
        expect(draft.inputPayloadRefs).toEqual([entryRef])
    })

    it("reports the model's answer journaled since the last draft as growth, not only tool results", async () => {
        const store = payloadStore()
        const journal = new InMemoryConversationJournal()
        const entryRef = await store.put(encodeTaskPayload({ kind: "user_input", text: "task" }))
        const state = stateWithEntry(entryRef)
        const pending: (number | undefined)[] = []
        const adapter = new ProductionComposeAdapter({
            payloads: store,
            journal,
            readState: () => state,
            conversation: new JournalConversationView(journal, new ProviderJournalMessageMaterializer(store)),
            compactionBarrier: {
                settleBeforeRound: async (input) => {
                    pending.push(input.pendingContextTokens)
                    return { kind: "ready" }
                },
            },
        })
        const signal = new AbortController().signal

        await adapter.compose({ admittedEntryIds: ["entry-1"], signal })
        // Usage reports this answer as a handful of output tokens; replayed, it is ~10K of input.
        await journal.append({
            operationId: "provider:1",
            payloadRef: await store.put(
                encodeTaskPayload({ kind: "provider_final", text: "A".repeat(40_000), turnPlan: { mode: "serial", blocks: [] } }),
            ),
            source: "provider",
        })
        await adapter.compose({ admittedEntryIds: [], signal })
        await adapter.compose({ admittedEntryIds: [], signal })

        // Nothing was drafted before the first round, so only tool results could count.
        expect(pending[0]).toBe(0)
        expect(pending[1]).toBeGreaterThanOrEqual(10_000)
        // The answer belongs to the request the second draft fixed, so it is not counted again.
        expect(pending[2]).toBe(0)
    })
})

describe("ProductionComposeAdapter continuation", () => {
    it.each([true, false])("routes recovery to tools usable in the frozen round (native: %s)", async (native) => {
        async function instructions(away: boolean) {
            const store = payloadStore()
            const journal = new InMemoryConversationJournal()
            const adapter = new ProductionComposeAdapter({
                payloads: store,
                journal,
                readState: () => createInitialTaskState("task-1"),
                continuation: new TurnContinuationRenderer({ usesNativeToolCalls: () => native }),
            })
            const result = await adapter.compose({
                admittedEntryIds: [],
                signal: new AbortController().signal,
                continuation: "no_tools_used",
                composeCommandId: "compose",
                freezeMaterial: async () => ({
                    id: "round-material:compose",
                    frozenRevision: 1,
                    notices: [],
                    inputs: [],
                    activeAway: away ? { source: "command", enteredRevision: 1, modeRevocation: 0 } : undefined,
                }),
            })
            if (!("draftRef" in result)) throw new Error("Expected a frozen draft")
            const payloads = [...store.contents.values()].map((bytes) =>
                decodeTaskPayload<{ kind: string; text?: string }>(bytes),
            )
            const reminder = payloads.find((payload) => payload.kind === "turn_continuation")?.text ?? ""
            expect(reminder.includes("<tool_name>")).toBe(!native)
            return [...reminder.matchAll(/`([a-z_]+)`/g)].map((match) => match[1])
        }
        const interactive = await instructions(false)
        expect(interactive).toEqual(expect.arrayContaining(["ask_followup_question", "qna_respond", "attempt_completion"]))
        const unattended = await instructions(true)
        expect(unattended).toContain("attempt_completion")
        expect(unattended).not.toContain("ask_followup_question")
        expect(unattended).not.toContain("qna_respond")
    })

    async function composeContinuation(
        journalAnswer: boolean,
        answer: Record<string, unknown> = {
            kind: "provider_final",
            text: "I am done.",
            turnPlan: { mode: "serial", blocks: [] },
        },
    ) {
        const store = payloadStore()
        const journal = new InMemoryConversationJournal()
        const entryRef = await store.put(encodeTaskPayload({ kind: "user_input", text: "task" }))
        const base = stateWithEntry(entryRef)
        const state: TaskState = { ...base, flow: { ...base.flow, textOnlyTurnStreak: 2, maxConsecutiveMistakes: 3 } }
        const seen: TurnContinuationInput[] = []
        const adapter = new ProductionComposeAdapter({
            payloads: store,
            journal,
            readState: () => state,
            conversation: new JournalConversationView(journal, new ProviderJournalMessageMaterializer(store)),
            continuation: {
                render: (input) => {
                    seen.push(input)
                    return "CONTINUE"
                },
            },
        })
        const signal = new AbortController().signal
        await adapter.compose({ admittedEntryIds: ["entry-1"], signal })
        if (journalAnswer) {
            await journal.append({
                operationId: "provider:1",
                payloadRef: await store.put(encodeTaskPayload(answer)),
                source: "provider",
            })
        }
        await adapter.compose({ admittedEntryIds: [], continuation: "no_tools_used", signal })
        return seen
    }

    it("hands the renderer the toolless answer and the kernel's streak and limit", async () => {
        const [input] = await composeContinuation(true)

        expect(input).toMatchObject({
            reason: "no_tools_used",
            toollessStreak: 2,
            toollessLimit: 3,
            previousResponse: { kind: "journaled", message: { role: "assistant" } },
        })
        expect(JSON.stringify(input?.previousResponse)).toContain("I am done.")
    })

    it("reports an answer that left nothing in the journal instead of an older message", async () => {
        const [input] = await composeContinuation(false)

        expect(input?.previousResponse).toEqual({ kind: "not_journaled" })
    })

    it("carries the provider's account of how the previous answer ended, even when it said nothing", async () => {
        const ending = { stopReason: "output_limit", outputTokens: 32_000 }
        const [truncated] = await composeContinuation(true, {
            kind: "provider_final",
            text: "<write_to_file>",
            ending,
            turnPlan: { mode: "serial", blocks: [] },
        })
        const [silent] = await composeContinuation(true, {
            kind: "provider_final",
            ending,
            turnPlan: { mode: "serial", blocks: [] },
        })

        expect(truncated?.previousResponse).toMatchObject({ kind: "journaled", ending })
        expect(silent?.previousResponse).toEqual({ kind: "not_journaled", ending })
    })
})

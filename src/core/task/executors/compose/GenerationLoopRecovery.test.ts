import { formatResponse } from "@core/prompts/responses"
import { describe, expect, it, vi } from "vitest"
import {
    type Command,
    type ComposeRoundCommand,
    createInitialTaskState,
    hydrate,
    type RoundMaterialPlan,
    type TaskState,
    type TransitionResult,
    transition,
} from "../../kernel"
import { TurnContinuationRenderer } from "../../session/TurnContinuationRenderer"
import { InMemoryConversationJournal, InMemoryTaskPayloadStore } from "../../stores"
import { decodeTaskPayload, encodeTaskPayload } from "../../stores/payload/TaskPayloadCodec"
import type { ProviderDraftEnvelope, ProviderGenerationLoopEnvelope } from "../../stores/payload/TaskPayloadEnvelopes"
import { JournalConversationView } from "../provider/service/JournalConversationView"
import { ProviderJournalMessageMaterializer } from "../provider/service/ProviderJournalMessageMaterializer"
import type { ComposeRoundInput } from "./ComposeCommandExecutor"
import { visibleStoppedReplyAt } from "./GenerationLoopRestore"
import { ProductionComposeAdapter } from "./ProductionComposeAdapter"

const WARNING = formatResponse.generationLoopWarning({ channel: "reasoning" })

function accepted(result: TransitionResult) {
    if (result.kind !== "accepted") throw new Error(result.diagnostic.message)
    return result
}

function composeCommand(commands: readonly Command[]): ComposeRoundCommand {
    const command = commands.find((candidate) => candidate.type === "compose.round")
    if (!command) throw new Error("Expected a real compose command")
    return command
}

async function fixture(options: { materialPlan?: boolean; incident?: boolean } = {}) {
    const payloads = new InMemoryTaskPayloadStore()
    const journal = new InMemoryConversationJournal()
    const plan: RoundMaterialPlan = { id: "round-material:crashed", frozenRevision: 3, inputs: [], notices: [] }
    // Only pre-crash facts are constructed. The stop commits before its kernel
    // event: this snapshot deliberately knows nothing about the durable incident.
    const snapshot: TaskState = {
        ...createInitialTaskState("loop-recovery"),
        revision: 4,
        flow: {
            phase: "running",
            provider: { commandId: "provider:1", originRevision: 4, status: "running", turnId: "turn-1" },
            ...(options.materialPlan
                ? {
                      compose: {
                          commandId: "crashed",
                          originRevision: 3,
                          status: "completed" as const,
                          admittedEntryIds: [],
                          materialPlan: plan,
                      },
                  }
                : {}),
        },
    }
    const appendStop = async (id: string, channel: "reasoning" | "text" = "reasoning") => {
        const envelope: ProviderGenerationLoopEnvelope = {
            kind: "provider_generation_loop",
            incidentId: id,
            channel,
            content: [],
        }
        await journal.append({
            operationId: `provider.generation_loop:${id}`,
            source: "provider",
            payloadRef: await payloads.put(encodeTaskPayload(envelope)),
            causation: { generation: snapshot.generation, commandId: "provider:1", originRevision: 4, turnId: "turn-1" },
        })
        return journal.watermark()
    }
    const stoppedAt = options.incident === false ? undefined : await appendStop("incident-1")
    let state = snapshot
    const restore = async (saved = state) => {
        const restored = hydrate({
            taskId: saved.taskId,
            snapshot: saved,
            journalTail: journal.watermark(),
            openReason: "crash_recovery",
            lastGenerationLoopAt: await visibleStoppedReplyAt(journal),
        })
        expect(restored.rebuilt).toBe(false)
        state = restored.state
        return restored
    }
    const submit = async () => {
        const submitted = accepted(
            transition(state, {
                type: "user.submit",
                generation: state.generation,
                entryId: `resume-${state.generation}`,
                payloadRef: await payloads.put(encodeTaskPayload({ kind: "user_input", text: "Continue the original task" })),
            }),
        )
        state = submitted.state
        return composeCommand(submitted.commands)
    }
    const live = () => {
        if (!stoppedAt) throw new Error("Expected a durable stop")
        const provider = state.flow.provider!
        const stopped = accepted(
            transition(state, {
                type: "provider.generation_loop",
                generation: state.generation,
                commandId: provider.commandId,
                originRevision: provider.originRevision,
                turnId: provider.turnId!,
                incidentId: "incident-1",
                channel: "reasoning",
                journalWatermark: stoppedAt,
            }),
        )
        state = stopped.state
        return composeCommand(stopped.commands)
    }
    const adapter = new ProductionComposeAdapter({
        payloads,
        journal,
        readState: () => state,
        continuation: new TurnContinuationRenderer({ usesNativeToolCalls: () => true }),
    })
    const prepare = async (command: ComposeRoundCommand, overrides: Partial<ComposeRoundInput> = {}) => {
        const result = await adapter.compose({
            ...command,
            composeCommandId: command.commandId,
            signal: new AbortController().signal,
            freezeMaterial: async () => {
                const frozen = accepted(
                    transition(state, {
                        type: "compose.freeze_requested",
                        generation: command.generation,
                        commandId: command.commandId,
                        originRevision: command.originRevision,
                    }),
                )
                state = frozen.state
                const materialPlan = state.flow.compose?.materialPlan
                if (!materialPlan) throw new Error("Expected a real material plan")
                return materialPlan
            },
            ...overrides,
        })
        if (!("draftRef" in result)) throw new Error("Expected the round to prepare a draft")
        return decodeTaskPayload<ProviderDraftEnvelope>(await payloads.read(result.draftRef))
    }
    const messages = async (draft: ProviderDraftEnvelope) =>
        new JournalConversationView(journal, new ProviderJournalMessageMaterializer(payloads)).messages(draft.journalThrough)
    // Payload reads are asynchronous, so inspect envelopes rather than depending
    // on the adapter's private operation-key spelling.
    const correctionEntries = async () => {
        const entries = await journal.read()
        const found = []
        for (const entry of entries) {
            if (!entry.payloadRef) continue
            const payload = decodeTaskPayload<{ kind: string; reason?: string }>(await payloads.read(entry.payloadRef))
            if (payload.kind === "turn_continuation" && payload.reason === "generation_loop") found.push(entry)
        }
        return found
    }
    return {
        payloads,
        journal,
        snapshot,
        stoppedAt,
        appendStop,
        restore,
        submit,
        live,
        prepare,
        messages,
        correctionEntries,
        state: () => state,
    }
}

describe("generation-loop correction across a restart", () => {
    it.each([false, true])("recovers a durable stop before its kernel event (materialPlan=%s)", async (materialPlan) => {
        const h = await fixture({ materialPlan })
        expect(h.snapshot.flow.lastGenerationLoopAt).toBeUndefined()
        const restored = await h.restore()
        expect(restored.state.flow.phase).toBe("paused")
        expect(restored.state.generation).toBe(h.snapshot.generation + 1)
        expect(restored.state.revision).toBeGreaterThan(h.snapshot.revision)
        expect(restored.state.flow.lastGenerationLoopAt).toEqual(h.stoppedAt)
        expect(
            restored.initialCommands.some((command) => command.type === "compose.round" || command.type === "provider.start"),
        ).toBe(false)
        expect(await h.correctionEntries()).toHaveLength(0)

        const command = await h.submit()
        expect(command.generation).toBe(restored.state.generation)
        expect(command.continuation).toBeUndefined()
        const draft = await h.prepare(command)
        const corrections = await h.correctionEntries()
        expect(corrections).toHaveLength(1)
        expect(draft.journalThrough!.seq).toBeGreaterThanOrEqual(corrections[0].watermark.seq)
        expect(JSON.stringify(await h.messages(draft)).split(WARNING)).toHaveLength(2)
    })

    it("prefers the latest journal stop over the earlier incident in the snapshot", async () => {
        const h = await fixture()
        h.live()
        const earlier = h.state()
        expect(earlier.flow.lastGenerationLoopAt).toEqual(h.stoppedAt)
        const latest = await h.appendStop("incident-2", "text")
        const restored = await h.restore()
        expect(restored.state.flow.lastGenerationLoopAt).toEqual(latest)
        expect(restored.state.generation).toBe(earlier.generation + 1)
        expect(restored.state.flow.phase).toBe("paused")
        const draft = await h.prepare(await h.submit())
        const corrections = await h.correctionEntries()
        expect(corrections).toHaveLength(1)
        expect(draft.journalThrough!.seq).toBeGreaterThanOrEqual(corrections[0].watermark.seq)
        const text = JSON.stringify(await h.messages(draft))
        expect(text.split(formatResponse.generationLoopWarning({ channel: "text" }))).toHaveLength(2)
        expect(text).not.toContain(WARNING)
    })

    it("keeps a real live correction exactly once across another hydrate and generation", async () => {
        const h = await fixture()
        const liveCommand = h.live()
        expect(liveCommand.continuation).toBe("generation_loop")
        const liveDraft = await h.prepare(liveCommand)
        const delivered = await h.correctionEntries()
        expect(delivered).toHaveLength(1)
        expect(JSON.stringify(await h.messages(liveDraft)).split(WARNING)).toHaveLength(2)
        const before = h.state()
        const restored = await h.restore()
        expect(restored.state.flow.phase).toBe("paused")
        expect(restored.state.generation).toBe(before.generation + 1)
        expect(restored.state.flow.lastGenerationLoopAt).toEqual(h.stoppedAt)
        const command = await h.submit()
        expect(command.commandId).not.toBe(liveCommand.commandId)
        const resumed = await h.prepare(command)
        expect(await h.correctionEntries()).toEqual(delivered)
        expect(resumed.journalThrough!.seq).toBeGreaterThanOrEqual(delivered[0].watermark.seq)
        expect(JSON.stringify(await h.messages(resumed)).split(WARNING)).toHaveLength(2)
    })

    it("does no stopped-reply scan for an ordinary round without an incident", async () => {
        const h = await fixture({ incident: false })
        await h.restore()
        expect(h.state().flow.lastGenerationLoopAt).toBeUndefined()
        const command = await h.submit()
        // Install only after restore/fixture work and stop measuring before
        // message materialization: those have their own legitimate journal reads.
        const read = vi.spyOn(h.journal, "read")
        const project = vi.spyOn(h.journal, "project")
        const draft = await h.prepare(command)
        expect(read).not.toHaveBeenCalled()
        expect(project).not.toHaveBeenCalled()
        read.mockRestore()
        project.mockRestore()
        expect(await h.correctionEntries()).toHaveLength(0)
        expect(JSON.stringify(await h.messages(draft))).not.toContain(WARNING)
    })

    it("looks up a consumed correction without reading the growing suffix", async () => {
        const h = await fixture()
        await h.prepare(h.live())
        const [delivered] = await h.correctionEntries()
        for (let index = 0; index < 64; index++) {
            await h.journal.append({
                operationId: `later:${index}`,
                source: "provider",
                payloadRef: await h.payloads.put(encodeTaskPayload({ kind: "provider_final", text: `later ${index}` })),
                causation: { generation: h.state().generation },
            })
        }
        await h.restore()
        const command = await h.submit()
        const read = vi.spyOn(h.journal, "read")
        const lookup = vi.spyOn(h.journal, "findByOperation")
        const draft = await h.prepare(command)
        expect(lookup).toHaveBeenCalledWith(delivered.operationId)
        expect(read).not.toHaveBeenCalled()
        read.mockRestore()
        lookup.mockRestore()
        expect(await h.correctionEntries()).toHaveLength(1)
        expect(JSON.stringify(await h.messages(draft)).split(WARNING)).toHaveLength(2)
    })

    it("bounds an unconsumed incident read to the stop position, not its suffix", async () => {
        const h = await fixture()
        for (let index = 0; index < 64; index++) {
            await h.journal.append({
                operationId: `unconsumed-later:${index}`,
                source: "provider",
                payloadRef: await h.payloads.put(encodeTaskPayload({ kind: "provider_final", text: `later ${index}` })),
                causation: { generation: 0 },
            })
        }
        await h.restore()
        const command = await h.submit()
        const read = vi.spyOn(h.journal, "read")
        await h.prepare(command)
        expect(read.mock.calls).toEqual([[{ seq: h.stoppedAt!.seq - 1 }, h.stoppedAt]])
        read.mockRestore()
        expect(await h.correctionEntries()).toHaveLength(1)
    })

    it("preserves no_tools_used without also correcting a stopped generation", async () => {
        const h = await fixture()
        await h.restore()
        const draft = await h.prepare(await h.submit(), { continuation: "no_tools_used" })
        expect(await h.correctionEntries()).toHaveLength(0)
        const text = (await h.messages(draft))
            .flatMap((message) =>
                typeof message.content === "string"
                    ? [message.content]
                    : message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
            )
            .join("\n")
        expect(text).not.toContain(WARNING)
        const continuations = []
        for (const entry of await h.journal.read()) {
            if (!entry.payloadRef) continue
            const payload = decodeTaskPayload<{ kind: string; reason?: string; text?: string }>(
                await h.payloads.read(entry.payloadRef),
            )
            if (payload.kind === "turn_continuation") continuations.push(payload)
        }
        expect(continuations).toEqual([expect.objectContaining({ reason: "no_tools_used", text: expect.any(String) })])
        expect(text).toContain(continuations[0].text)
    })
})

import path from "node:path"
import { InstanceDatabase, InstanceLayout, openInstanceStorage } from "@/core/storage/instance"
import { type DurableTaskSnapshot, openTaskJournalStores } from "@/core/task/stores"
import { FileTaskStateVault } from "@/core/task/stores/FileTaskStateVault"
import { encodeTaskPayload } from "@/core/task/stores/payload/TaskPayloadCodec"
import type { ProviderGenerationLoopEnvelope } from "@/core/task/stores/payload/TaskPayloadEnvelopes"

export async function readLoopSnapshot(documents: string, taskId: string): Promise<DurableTaskSnapshot> {
    const layout = new InstanceLayout(path.join(documents, "tasks", taskId))
    const snapshot = await new FileTaskStateVault(layout.stateFile).load(taskId)
    if (!snapshot?.state.flow.provider || snapshot.state.flow.provider.status !== "running") {
        throw new Error("Expected the isolated task's in-flight provider snapshot")
    }
    return snapshot
}

/** Seeds the crash window after the stop committed but before its kernel event. The host must be closed. */
export async function seedLoopIncident(documents: string, snapshot: DurableTaskSnapshot, materialPlan: boolean): Promise<void> {
    let { state } = snapshot
    const provider = state.flow.provider
    const compose = state.flow.compose
    if (!provider || !compose?.draftRef) throw new Error("Expected a prepared in-flight round")
    const root = path.join(documents, "tasks", state.taskId)
    const storage = openInstanceStorage(root)
    try {
        const { journal, payloads } = await openTaskJournalStores(
            await storage.openDatabase(InstanceDatabase.Journal, "e2e-loop-incident-writer"),
        )
        if (materialPlan) {
            const earlier = await journal.append({
                operationId: `provider.generation_loop:earlier:${provider.commandId}`,
                payloadRef: await payloads.put(
                    encodeTaskPayload({
                        kind: "provider_generation_loop",
                        incidentId: `generation_loop:earlier:${provider.commandId}`,
                        channel: "text",
                        content: [],
                    } satisfies ProviderGenerationLoopEnvelope),
                ),
                source: "provider",
                causation: { generation: state.generation },
            })
            state = { ...state, flow: { ...state.flow, lastGenerationLoopAt: earlier.watermark } }
        }
        const incident: ProviderGenerationLoopEnvelope = {
            kind: "provider_generation_loop",
            incidentId: `generation_loop:${provider.commandId}`,
            channel: "reasoning",
            content: [],
        }
        await journal.append({
            operationId: `provider.generation_loop:${provider.commandId}`,
            payloadRef: await payloads.put(encodeTaskPayload(incident)),
            source: "provider",
            causation: {
                commandId: provider.commandId,
                originRevision: provider.originRevision,
                generation: state.generation,
                turnId: provider.turnId,
            },
        })
    } finally {
        await storage.close()
    }
    // Retain the actual pre-event snapshot, including the old-generation outbox.
    // The second variant also exercises the supported draft path without a material plan.
    await restoreLoopSnapshot(documents, { ...snapshot, state }, materialPlan)
}

/** Restores a captured in-flight snapshot only after the isolated host has closed. */
export async function restoreLoopSnapshot(
    documents: string,
    snapshot: DurableTaskSnapshot,
    materialPlan: boolean,
): Promise<void> {
    const { state } = snapshot
    const compose = state.flow.compose
    if (!compose) throw new Error("Expected a captured in-flight compose state")
    const { materialPlan: _plan, ...withoutPlan } = compose
    const layout = new InstanceLayout(path.join(documents, "tasks", state.taskId))
    await new FileTaskStateVault(layout.stateFile).save({
        ...snapshot,
        state: { ...state, flow: { ...state.flow, compose: materialPlan ? compose : withoutPlan } },
    })
}

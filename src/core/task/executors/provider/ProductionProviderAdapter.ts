import { formatResponse } from "@core/prompts/responses"
import type { ClineAssistantContent } from "@shared/messages/content"
import type { GenerationLoopChannel, ProviderTurnPlan } from "../../kernel"
import type { TaskPayloadStore } from "../../stores"
import { decodeTaskPayload, encodeTaskPayload } from "../../stores/payload/TaskPayloadCodec"
import type {
    ProviderBlockOutput,
    ProviderDraftEnvelope,
    ProviderFinalEnvelope,
    ProviderGenerationLoopEnvelope,
    ProviderInterruptedEnvelope,
} from "../../stores/payload/TaskPayloadEnvelopes"
import type {
    ProviderExecutionChunk,
    ProviderExecutionInput,
    ProviderExecutionPort,
    ProviderReplyPresentationRows,
} from "./ProviderCommandExecutor"
import type { ProviderAttemptTiming, ProviderReceivingEstimate, ProviderRetryNotice } from "./service/ProviderRequestReport"

export type ProductionProviderChunk =
    | {
          readonly kind: "partial"
          readonly transientId: string
          readonly text: string
          /** The reasoning streamed so far, shown while the model thinks. */
          readonly reasoning?: string
          readonly replyRows?: ProviderReplyPresentationRows
          readonly projection?: Readonly<Record<string, unknown>>
      }
    | { readonly kind: "usage"; readonly usage: Readonly<Record<string, number>>; readonly currency?: string }
    /** How much the streaming response occupies so far. */
    | ({ readonly kind: "receiving" } & ProviderReceivingEstimate)
    /** The request failed before its first chunk and will be sent again. */
    | { readonly kind: "retry"; readonly notice: ProviderRetryNotice }
    /** The stream completed; how long the attempt that produced it took. Sent before the final reply. */
    | { readonly kind: "timing"; readonly timing: ProviderAttemptTiming }
    /** The user stopped the reply; what it already said is kept, and nothing it was still calling runs. */
    | {
          readonly kind: "interrupted"
          readonly transientId: string
          readonly text: string
          readonly reasoning?: string
          readonly content: ProviderInterruptedEnvelope["content"]
      }
    /**
     * The reply was stopped because it kept repeating one unit.
     *
     * It never became a turn: `content` carries only what already happened (hosted
     * calls the provider ran, signed reasoning), and the repeated prose is absent.
     */
    | {
          readonly kind: "generation_loop"
          readonly transientId: string
          readonly channel: GenerationLoopChannel
          readonly content: readonly ClineAssistantContent[]
      }
    | {
          readonly kind: "final"
          readonly turnId: string
          readonly transientId?: string
          readonly text?: string
          readonly reasoning?: string
          readonly content?: ProviderFinalEnvelope["content"]
          readonly modelInfo?: ProviderFinalEnvelope["modelInfo"]
          /** Whether the Profile marks the model custom; reported with diagnostics, never journaled. */
          readonly modelCustom?: boolean
          /** How the reply ended; journaled with it so the next round can say why it continues. */
          readonly ending?: ProviderFinalEnvelope["ending"]
          readonly mode: ProviderTurnPlan["mode"]
          readonly blocks: readonly ProviderBlockOutput[]
          /** Chat rows of the calls the turn settled; see ProviderTextPresentationPort. */
          readonly toolRows?: readonly number[]
      }

export interface ProductionProviderService {
    start(input: {
        readonly draftRef: string
        readonly draft: ProviderDraftEnvelope
        readonly turnId?: string
        readonly signal: AbortSignal
    }): AsyncIterable<ProductionProviderChunk>
    recordUsage?(usage: Readonly<Record<string, number>>): void
}

export interface ProductionProviderAdapterOptions {
    readonly payloads: TaskPayloadStore
    readonly service: ProductionProviderService
}

/** Plain text with no call is the only warning; prose beside a call is an ordinary reply. */
function plainTextWarningOf(text: string | undefined, blocks: ProviderTurnPlan["blocks"]): ProviderTurnPlan["plainTextWarning"] {
    return text?.trim() && blocks.length === 0 ? "text_only" : undefined
}

/** Translates provider values to immutable payload refs consumed by the kernel. */
export class ProductionProviderAdapter implements ProviderExecutionPort {
    constructor(private readonly options: ProductionProviderAdapterOptions) {}

    async recoverFinal(payloadRef: string) {
        const payload = decodeTaskPayload<ProviderFinalEnvelope>(await this.options.payloads.read(payloadRef))
        if (payload.kind !== "provider_final") throw new Error("InvalidProviderFinalPayload")
        return {
            turnPlan: payload.turnPlan,
            ...(payload.modelInfo === undefined ? {} : { modelInfo: payload.modelInfo }),
        }
    }

    /** Read back the channel of a stop this command already journaled. */
    async recoverGenerationLoop(payloadRef: string) {
        const payload = decodeTaskPayload<ProviderGenerationLoopEnvelope>(await this.options.payloads.read(payloadRef))
        if (payload.kind !== "provider_generation_loop") throw new Error("InvalidProviderGenerationLoopPayload")
        return { channel: payload.channel }
    }

    async *start(input: ProviderExecutionInput): AsyncIterable<ProviderExecutionChunk> {
        const draft = decodeTaskPayload<ProviderDraftEnvelope>(await this.options.payloads.read(input.draftRef))
        if (draft.kind !== "provider_draft") throw new Error("InvalidProviderDraftPayload")
        for await (const chunk of this.options.service.start({ ...input, draft })) {
            if (chunk.kind === "interrupted") {
                // Produced only after the stop, so it is the one chunk the stop lets through.
                const payload: ProviderInterruptedEnvelope = { kind: "provider_interrupted", content: chunk.content }
                yield {
                    kind: "interrupted",
                    transientId: chunk.transientId,
                    payloadRef: await this.options.payloads.put(encodeTaskPayload(payload)),
                    text: chunk.text,
                    ...(chunk.reasoning === undefined ? {} : { reasoning: chunk.reasoning }),
                }
                continue
            }
            if (chunk.kind === "generation_loop") {
                // Durable before the rest: the stop is a fact a restart settles once,
                // and the warning it words is the one the next request carries.
                const payload: ProviderGenerationLoopEnvelope = {
                    kind: "provider_generation_loop",
                    incidentId: `generation_loop:${input.turnId ?? input.draftRef}`,
                    channel: chunk.channel,
                    content: chunk.content,
                }
                yield {
                    kind: "generation_loop",
                    transientId: chunk.transientId,
                    payloadRef: await this.options.payloads.put(encodeTaskPayload(payload)),
                    channel: chunk.channel,
                    noticeText: formatResponse.generationLoopWarning({ channel: chunk.channel }),
                }
                continue
            }
            // Drained rather than left: returning here would close the service before
            // it reports what the stopped reply had already said.
            if (input.signal.aborted) continue
            if (chunk.kind === "usage" || chunk.kind === "retry" || chunk.kind === "receiving" || chunk.kind === "timing") {
                yield chunk
                continue
            }
            if (chunk.kind === "partial") {
                yield {
                    kind: "partial",
                    transientId: chunk.transientId,
                    // Partial content stays in the transient plane; only final or
                    // interrupted replies receive durable payload references.
                    text: chunk.text,
                    ...(chunk.reasoning === undefined ? {} : { reasoning: chunk.reasoning }),
                    ...(chunk.replyRows === undefined ? {} : { replyRows: chunk.replyRows }),
                    ...(chunk.projection === undefined ? {} : { projection: chunk.projection }),
                }
                continue
            }
            const blocks = await Promise.all(
                chunk.blocks.map(async (block) => ({
                    blockId: block.blockId,
                    attempt: block.attempt,
                    index: block.index,
                    lanes: block.lanes,
                    turnEnding: block.turnEnding,
                    ...(block.disposition ? { disposition: block.disposition } : {}),
                    invocationRef: await this.options.payloads.put(encodeTaskPayload(block.invocation)),
                    approval: block.approval,
                })),
            )
            const plainTextWarning = plainTextWarningOf(chunk.text, blocks)
            const turnPlan: ProviderTurnPlan = {
                mode: chunk.mode,
                blocks,
                ...(plainTextWarning === undefined ? {} : { plainTextWarning }),
            }
            const finalPayload: ProviderFinalEnvelope = {
                kind: "provider_final",
                ...(chunk.text === undefined ? {} : { text: chunk.text }),
                ...(chunk.content === undefined ? {} : { content: chunk.content }),
                ...(chunk.modelInfo === undefined ? {} : { modelInfo: chunk.modelInfo }),
                ...(chunk.ending === undefined ? {} : { ending: chunk.ending }),
                turnPlan,
            }
            yield {
                kind: "final",
                turnId: chunk.turnId,
                ...(chunk.transientId === undefined ? {} : { transientId: chunk.transientId }),
                payloadRef: await this.options.payloads.put(encodeTaskPayload(finalPayload)),
                ...(chunk.text === undefined ? {} : { text: chunk.text }),
                ...(chunk.reasoning === undefined ? {} : { reasoning: chunk.reasoning }),
                ...(chunk.toolRows === undefined ? {} : { toolRows: chunk.toolRows }),
                ...(chunk.modelInfo === undefined ? {} : { modelInfo: chunk.modelInfo }),
                ...(chunk.modelCustom === undefined ? {} : { modelCustom: chunk.modelCustom }),
                turnPlan,
            }
        }
    }

    recordUsage(usage: Readonly<Record<string, number>>): void {
        this.options.service.recordUsage?.(usage)
    }
}

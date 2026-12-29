import type { UiAsk } from "@shared/ExtensionMessage"
import type { ClineContent } from "@shared/messages"
import type { InteractionKind } from "./Interaction"
import type { InteractionDraft, InteractionResponse, InteractionSelection } from "./InteractionResponse"

export interface OpenInteractionRequest {
    turnId: string
    interactionId: string
    kind: InteractionKind
    externalCommand?: true
    presentation: string
    existingTs?: number
    /** Runtime-only hook after durable final presentation, before admitting feedback. Never replayed on restore. */
    afterPresented?: () => Promise<void>
    /** Only a successful manual dialog admission invokes this hook. Restored replies never replay it. */
    afterAdmitted?: () => Promise<void>
    /**
     * `interrupt` takes the slot over from a dialog already waiting for the
     * user, which comes back unchanged once this one is answered. Without it a
     * waiting dialog refuses the request.
     */
    placement?: "interrupt"
}

export interface CompleteInteractionRequest {
    turnId: string
    interactionId: string
    completionId: string
    presentation: string
    existingTs?: number
    afterPresented?: () => Promise<void>
}

export interface RetryInteractionRequest {
    turnId: string
    interactionId: string
    apiIndex: number
    presentation: string
    persistedRequest?: boolean
    retryContent?: ClineContent[]
}

export interface MistakeLimitInteractionRequest {
    turnId: string
    interactionId: string
    apiIndex: number
    presentation: string
}

export interface InteractionOutcome {
    /** Distinguishes an automatic deadline outcome from user-authored input. */
    origin?: "user" | "timeout"
    /** The accepted body follows the paired result as ordered round material. */
    roundMaterialOwned?: true
    actionId: InteractionResponse["actionId"]
    draft?: InteractionDraft
    selection?: InteractionSelection
    /** A causal presentation owner already handled the pure user-authored row. */
    feedbackPresented?: boolean
}

export interface InteractionAnchor {
    messageTs: number
    messageType: "ask" | "say"
    taskAsk?: UiAsk
}

export interface ActiveInteraction {
    taskId: string
    turnId: string
    interactionId: string
    kind: InteractionKind
    status: "opening" | "awaiting" | "resolving"
    createdRevision: number
    persistedRequest?: boolean
    retryContent?: ClineContent[]
    anchor?: InteractionAnchor
    acceptedResponse?: InteractionResponse
}

export interface AwaitingUserDurableBoundary {
    readonly turnId: string
    readonly interactionId: string
    readonly kind: InteractionKind
}

export interface DetachedInteractionContinuationContext {
    interaction: Readonly<ActiveInteraction>
    outcome: InteractionOutcome
    isCurrent(): boolean
    resolve(): Promise<void>
}

export type DetachedInteractionContinuation = (context: DetachedInteractionContinuationContext) => Promise<void>

import { createHash } from "node:crypto"
import type {
    PendingUsageAttemptObservation,
    PendingUsageLogicalClaim,
    SettledUsageAttemptShard,
} from "@/core/storage/telemetry-remote/UsageObservationSpool"
import { dlineUserAgent } from "@/services/EnvUtils"
import type { DeliveryOutcome } from "../contracts/classification"
import { USAGE_GRANT_HARD_LIMITS } from "../contracts/deviceGrant"
import { DLINE_CONTRACT } from "../contracts/otlpProduction"
import {
    afterAcknowledged,
    afterRateLimited,
    type ChannelPacing,
    INITIAL_PACING,
    isWaiting,
    MAX_WAIT_MS,
    mayStartBatch,
    type ReplayBudget,
    replayBudgetExhausted,
    replayDelayMs,
} from "../contracts/pacing"
import { buildUsageBody, type UsageBodyGrant, type UsageBodyWire, type UsageClientWire } from "../contracts/usageBody"
import { canonicalUsageBodyBytes, type UsageBodyViolation, validateUsageBodySchema } from "../contracts/usageBodySchema"
import {
    type AttemptBucket,
    type AttemptBucketState,
    appendAttemptToBucketsWithTarget,
    claimLogicalExecution,
    emptyAttemptBucketState,
    sealOpenAttemptBucket,
    sealOpenAttemptBucketIfDue,
} from "./attemptBucket"
export interface UsageAttemptInflight {
    readonly requestId: string
    readonly bodySha256: string
    readonly bucketIds: readonly string[]
    /**
     * When this manifest was created. It is the origin of the immutable replay
     * horizon, so a 429 wait or a credential wait never moves it.
     */
    readonly createdAt: number
    readonly attempts: number
    readonly notBefore: number
    /**
     * `User-Agent` frozen with the manifest. The service fingerprints a replay on
     * the exact agent, and `body.client.version` must match it, so a replay from a
     * newer build may not restate it (usage-contract §14).
     */
    readonly userAgent?: string
    /** `X-Dline-Contract` frozen with the manifest; absent only on a manifest persisted before the freeze. */
    readonly contract?: string
}

/** The `User-Agent` a manifest is bound to for as long as it may be replayed. */
export function usageUserAgent(clientVersion: string): string {
    return dlineUserAgent(clientVersion)
}

/**
 * The headers a replay must reuse exactly.
 *
 * A manifest persisted before these fields existed carries none, so the version
 * is recovered from the stored canonical body: that body was accepted for the
 * manifest's identity, and the running build is not evidence of what it says.
 */
export function usageReplayIdentity(
    inflight: Pick<UsageAttemptInflight, "userAgent" | "contract">,
    body: Uint8Array,
): { readonly userAgent: string; readonly contract: string } | undefined {
    const contract = inflight.contract ?? DLINE_CONTRACT
    if (inflight.userAgent) return { userAgent: inflight.userAgent, contract }
    const version = clientVersionOfUsageBody(body)
    return version === undefined ? undefined : { userAgent: usageUserAgent(version), contract }
}

function clientVersionOfUsageBody(body: Uint8Array): string | undefined {
    let parsed: unknown
    try {
        parsed = JSON.parse(new TextDecoder().decode(body)) as unknown
    } catch {
        return undefined
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
    const client = (parsed as Record<string, unknown>).client
    if (typeof client !== "object" || client === null || Array.isArray(client)) return undefined
    const version = (client as Record<string, unknown>).version
    return typeof version === "string" && version.length > 0 ? version : undefined
}

/** Machine-wide schema 4 bucket state, changed only by the fenced repository lease holder. */
export interface UsageAttemptObservationCheckpoint {
    readonly revision: number
    /** Bucket that owns the reduced attempt; the checkpoint is released with that bucket. */
    readonly bucketId: string
}

export interface UsageAttemptOutboxState {
    /** Lowest policy generation still legal after the last destructive reset. */
    readonly policyGeneration: number
    readonly pacing: ChannelPacing
    readonly buckets: AttemptBucketState
    /** Shards included by the last committed fold; retained until those files disappear. */
    readonly foldedShards: readonly string[]
    /** Highest revision durably reduced for each finalized attempt ID while its bucket remains retained. */
    readonly observationRevisions: Readonly<Record<string, UsageAttemptObservationCheckpoint>>
    /** Logical request ID → bucket of its one coverage claim, released with that bucket. */
    readonly logicalClaims: Readonly<Record<string, string>>
    /** Local sessions already counted in `sessionsStarted`, oldest first; they outlive their buckets. */
    readonly sessionClaims: readonly UsageSessionClaim[]
    readonly inflight?: UsageAttemptInflight
}

export interface UsageSessionClaim {
    readonly sessionId: string
    readonly bucketId: string
}

/** Sessions are process starts; this many claims cover every window a machine plausibly ran since. */
export const USAGE_SESSION_CLAIMS_MAX = 1_024

export type UsageInflightResolution =
    | Extract<DeliveryOutcome, { kind: "acknowledged" | "replay" | "wait" | "too_large" | "discard" }>
    | { readonly kind: "body_lost" }
    /** The manifest's immutable replay horizon has passed; it is lost before any HTTP is sent. */
    | { readonly kind: "replay_expired" }
    /** The frozen `User-Agent` could not be recovered, so no identity-preserving replay is possible. */
    | { readonly kind: "replay_identity_lost" }

/** A 7-day service wait plus the longest unknown-outcome replay horizon a grant may name. */
export const USAGE_ATTEMPT_BACKLOG_MAX_AGE_MS = MAX_WAIT_MS + USAGE_GRANT_HARD_LIMITS.maxRequestReplayAgeMs
/** A bounded FIFO prefix large enough for 512 maximum-size requests. */
export const USAGE_ATTEMPT_BACKLOG_MAX_BUCKETS = 4_096
/**
 * Durable bucket plus checkpoint budget; exact request bodies remain separately
 * capped at 64 KiB.
 *
 * The backlog is rewritten in place under the outbox lock on every mutation, so
 * this budget is also a bound on how long one window holds that lock. At the
 * previous 64 MB one cycle read, parsed, compared and fsynced a document of that
 * size several times, and other windows missed their five-second acquire budget
 * while it did. 8 MB holds roughly 1,800 average buckets, which is far more than
 * a day of production, and keeps one lock hold in the low hundreds of
 * milliseconds.
 */
export const USAGE_ATTEMPT_BACKLOG_MAX_BYTES = 8 * 1024 * 1024

export function emptyUsageAttemptOutbox(
    policyGeneration: number,
    carried: Pick<Partial<UsageAttemptOutboxState>, "pacing"> = {},
): UsageAttemptOutboxState {
    if (!Number.isSafeInteger(policyGeneration) || policyGeneration < 0) {
        throw new Error("Usage attempt policy generation must be a non-negative safe integer")
    }
    return {
        policyGeneration,
        pacing: carried.pacing ?? INITIAL_PACING,
        buckets: emptyAttemptBucketState(),
        foldedShards: [],
        observationRevisions: {},
        logicalClaims: {},
        sessionClaims: [],
    }
}

export interface UsageAttemptObservationRejection {
    readonly shardName: string
    readonly observation: PendingUsageAttemptObservation
    readonly violations: readonly string[]
}

export interface UsageAttemptFoldOptions {
    readonly currentPolicyGeneration: number
    readonly newBucketId: () => string
    readonly sealedAt: number
    readonly eventWindowMs?: number
    /** Capacity of one request under the current grant; see {@link usageBucketFitsGrant}. */
    readonly fits?: (sealed: AttemptBucket) => boolean
    /**
     * The grant's `durationBucketThresholdMs`: how much accumulated attempt time one
     * bucket may hold. The service echoes this constant today, so leaving it unset
     * keeps the compiled default; reading it from the grant means a service that
     * changes the value does not need a client release to follow it.
     */
    readonly durationBucketThresholdMs?: number
    readonly onRejected?: (rejection: UsageAttemptObservationRejection) => void
}

const CAPACITY_RULES: ReadonlySet<UsageBodyViolation["rule"]> = new Set(["capacity", "body_size", "write_budget"])

/**
 * Whether one sealed bucket alone forms a request within the effective grant
 * limits. Only capacity counts here; any other violation is a defect that the
 * batch selection reports as loss evidence.
 */
export function usageBucketFitsGrant(grant: UsageBodyGrant, client: UsageClientWire): (sealed: AttemptBucket) => boolean {
    const validation = { limits: grant.contract, clientVersion: client.version }
    return (sealed) =>
        !validateUsageBodySchema(buildUsageBody([sealed], client), validation).some((violation) =>
            CAPACITY_RULES.has(violation.rule),
        )
}

/**
 * Deterministically fold settled process shards into durable open/sealed buckets.
 *
 * All candidates are sorted independently of process completion order. A shard
 * checkpoint, per-attempt revision, session claim and logical coverage claim are
 * committed with the bucket mutation; replaying the same settled files is
 * therefore a no-op. A higher revision after an attempt was already reduced is
 * rejected rather than double-counted: the finalizer publishes only its final
 * revision. Logical claims run after every attempt of the fold, so a claim never
 * precedes the attempt it names.
 */
export function foldUsageAttemptShards(
    state: UsageAttemptOutboxState,
    shards: readonly SettledUsageAttemptShard[],
    options: UsageAttemptFoldOptions,
): UsageAttemptOutboxState {
    if (!Number.isSafeInteger(options.currentPolicyGeneration) || options.currentPolicyGeneration < state.policyGeneration) {
        throw new Error("Usage attempt policy generation is invalid")
    }
    if (!Number.isSafeInteger(options.sealedAt) || options.sealedAt < 0) throw new Error("Usage attempt seal time is invalid")

    const alreadyFolded = new Set(state.foldedShards)
    const candidates: { shardName: string; observation: PendingUsageAttemptObservation }[] = []
    for (const shard of shards) {
        if (alreadyFolded.has(shard.name)) continue
        for (const observation of shard.observations) candidates.push({ shardName: shard.name, observation })
    }
    candidates.sort(compareAttemptCandidates)

    let buckets = state.buckets
    const revisions = { ...state.observationRevisions }
    const logicalClaims = { ...state.logicalClaims }
    const sessionClaims = [...state.sessionClaims]
    const claimedSessions = new Set(sessionClaims.map((claim) => claim.sessionId))
    for (const candidate of candidates) {
        const { observation: pending } = candidate
        const observation = pending.observation
        if (
            observation.policyGeneration < state.policyGeneration ||
            observation.policyGeneration > options.currentPolicyGeneration
        ) {
            continue
        }
        const reduced = revisions[pending.id]
        if (reduced !== undefined) {
            if (pending.revision > reduced.revision) {
                options.onRejected?.({
                    ...candidate,
                    violations: ["revision_after_checkpoint"],
                })
            }
            continue
        }
        const startsSession = !claimedSessions.has(pending.localSessionId)
        const logicalClaimed = logicalClaims[observation.logicalRequestId] !== undefined
        try {
            const appended = appendAttemptToBucketsWithTarget(buckets, observation, {
                newBucketId: options.newBucketId,
                sealedAt: () => options.sealedAt,
                eventWindowMs: options.eventWindowMs,
                ...(options.durationBucketThresholdMs === undefined
                    ? {}
                    : { durationThresholdMs: options.durationBucketThresholdMs }),
                fits: options.fits,
                startsSession,
                logicalClaimed,
            })
            buckets = appended.state
            revisions[pending.id] = { revision: pending.revision, bucketId: appended.bucketId }
            if (startsSession) {
                claimedSessions.add(pending.localSessionId)
                sessionClaims.push({ sessionId: pending.localSessionId, bucketId: appended.bucketId })
            }
            if (observation.logicalExecution && !logicalClaimed) logicalClaims[observation.logicalRequestId] = appended.bucketId
        } catch (error) {
            options.onRejected?.({ ...candidate, violations: [attemptReductionViolation(error)] })
        }
    }

    for (const claim of sortedClaims(shards, alreadyFolded)) {
        if (logicalClaims[claim.logicalRequestId] !== undefined) continue
        const attemptBucketId = revisions[claim.attemptObservationId]?.bucketId
        if (attemptBucketId === undefined) continue
        try {
            const claimed = claimLogicalExecution(buckets, claim)
            if (claimed.bucketId !== undefined && !fitsOpenBucket(claimed.state, options)) {
                // Attaching would make the open bucket unsendable; the request stays unreported instead.
                logicalClaims[claim.logicalRequestId] = claimed.bucketId
                continue
            }
            buckets = claimed.state
            if (claimed.bucketId !== undefined) logicalClaims[claim.logicalRequestId] = claimed.bucketId
            // Its bucket already sealed the request as unreported; recording the claim keeps a duplicate from attaching.
            else if (buckets.open?.bucketId !== attemptBucketId) logicalClaims[claim.logicalRequestId] = attemptBucketId
        } catch {
            // The spool validated the claim; a claim that still cannot apply leaves the request unreported.
        }
    }

    return {
        ...state,
        buckets,
        foldedShards: shards.map((shard) => shard.name),
        observationRevisions: revisions,
        logicalClaims,
        sessionClaims: sessionClaims.slice(-USAGE_SESSION_CLAIMS_MAX),
    }
}

function fitsOpenBucket(state: AttemptBucketState, options: UsageAttemptFoldOptions): boolean {
    if (!options.fits || !state.open) return true
    const sealed = sealOpenAttemptBucket(state, Math.max(options.sealedAt, state.open.lastAttemptAt)).sealed.at(-1)
    return sealed === undefined || options.fits(sealed)
}

function sortedClaims(
    shards: readonly SettledUsageAttemptShard[],
    alreadyFolded: ReadonlySet<string>,
): PendingUsageLogicalClaim[] {
    return shards
        .filter((shard) => !alreadyFolded.has(shard.name))
        .flatMap((shard) => shard.claims)
        .sort((left, right) => left.receivedAt - right.receivedAt || left.logicalRequestId.localeCompare(right.logicalRequestId))
}

function compareAttemptCandidates(
    left: { readonly shardName: string; readonly observation: PendingUsageAttemptObservation },
    right: { readonly shardName: string; readonly observation: PendingUsageAttemptObservation },
): number {
    return (
        left.observation.observation.admittedAt - right.observation.observation.admittedAt ||
        left.observation.id.localeCompare(right.observation.id) ||
        right.observation.revision - left.observation.revision ||
        left.shardName.localeCompare(right.shardName)
    )
}

function attemptReductionViolation(error: unknown): string {
    return error instanceof Error ? `attempt_reduction:${error.name}` : "attempt_reduction:unknown"
}

export interface UsageAttemptBacklogLoss {
    readonly bucketIds: readonly string[]
    readonly violations: readonly ("backlog_age" | "backlog_capacity")[]
}

export interface UsageAttemptBacklogBoundOptions {
    readonly maxAgeMs?: number
    readonly maxOpenBucketAgeMs?: number
    readonly maxBuckets?: number
    readonly maxBytes?: number
}

export interface UsageAttemptBacklogBoundResult {
    readonly state: UsageAttemptOutboxState
    readonly losses: readonly UsageAttemptBacklogLoss[]
    readonly retainedBytes: number
}

/**
 * Seal low-frequency work and retain one bounded FIFO prefix.
 *
 * An immutable inflight is kept as a unit until its retention age expires. When
 * capacity cannot retain every later bucket, the newest suffix is released with
 * loss evidence so recovery continues draining the oldest surviving work first.
 */
export function boundUsageAttemptBacklog(
    state: UsageAttemptOutboxState,
    now: number,
    options: UsageAttemptBacklogBoundOptions = {},
): UsageAttemptBacklogBoundResult {
    const maxAgeMs = positiveBound(options.maxAgeMs ?? USAGE_ATTEMPT_BACKLOG_MAX_AGE_MS, "backlog age")
    const maxBuckets = positiveBound(options.maxBuckets ?? USAGE_ATTEMPT_BACKLOG_MAX_BUCKETS, "backlog bucket limit")
    const maxBytes = positiveBound(options.maxBytes ?? USAGE_ATTEMPT_BACKLOG_MAX_BYTES, "backlog byte limit")
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("Usage attempt backlog time is invalid")

    let bounded: UsageAttemptOutboxState = {
        ...state,
        buckets: sealOpenAttemptBucketIfDue(state.buckets, now, options.maxOpenBucketAgeMs),
    }
    const ageExpired = new Set(
        bounded.buckets.sealed.filter((bucket) => now - (bucket.sealedAt ?? now) >= maxAgeMs).map((bucket) => bucket.bucketId),
    )
    if (bounded.inflight?.bucketIds.some((bucketId) => ageExpired.has(bucketId))) {
        for (const bucketId of bounded.inflight.bucketIds) ageExpired.add(bucketId)
    }
    if (ageExpired.size > 0) bounded = releaseAttemptBuckets(bounded, ageExpired)

    // One measurement feeds both this gate and the FIFO walk below. Formatting the
    // document three times per cycle is the same waste as the per-candidate pass,
    // just a smaller constant factor.
    let measured = measureAttemptBacklog(bounded)
    if (measuredTotalBytes(measured) > maxBytes || retainedAttemptBucketCount(bounded) > maxBuckets) {
        bounded = { ...bounded, buckets: sealOpenAttemptBucket(bounded.buckets, now) }
        measured = measureAttemptBacklog(bounded)
    }
    const bytesByBucket = measured.bytesByBucket

    const protectedIds = new Set(bounded.inflight?.bucketIds ?? [])
    // Measure every bucket once. Reserializing the whole retained prefix per
    // candidate bucket is quadratic in the backlog size and runs while the
    // outbox lock is held, so a few thousand pending buckets made one cycle
    // serialize gigabytes and left every other window waiting past its acquire
    // budget. Bucket cost is independent of which siblings are retained, so a
    // running total is exactly the same number.
    const bytesOf = (bucket: AttemptBucket): number => bytesByBucket.get(bucket.bucketId) ?? 0
    const kept: AttemptBucket[] = []
    const capacityDropped: string[] = []
    let keptBytes = measured.fixedBytes
    let capacityReached = false
    for (const bucket of bounded.buckets.sealed) {
        if (protectedIds.has(bucket.bucketId)) {
            kept.push(bucket)
            keptBytes += bytesOf(bucket)
            continue
        }
        if (capacityReached) {
            capacityDropped.push(bucket.bucketId)
            continue
        }
        if (kept.length + 1 > maxBuckets || keptBytes + bytesOf(bucket) > maxBytes) {
            capacityReached = true
            capacityDropped.push(bucket.bucketId)
        } else {
            kept.push(bucket)
            keptBytes += bytesOf(bucket)
        }
    }
    // What survives is exactly the walked prefix, so its cost is already known.
    // Re-measuring here would format the document once more for a number the loop
    // just accumulated.
    const retainedBytes = keptBytes
    if (capacityDropped.length > 0) {
        bounded = releaseAttemptBuckets({ ...bounded, buckets: { sealed: kept } }, new Set(capacityDropped))
    } else if (bounded.buckets.open === undefined) {
        bounded = pruneAttemptCheckpoints({ ...bounded, buckets: { sealed: kept } })
    }

    const losses: UsageAttemptBacklogLoss[] = []
    if (ageExpired.size > 0) losses.push({ bucketIds: [...ageExpired], violations: ["backlog_age"] })
    if (capacityDropped.length > 0) losses.push({ bucketIds: capacityDropped, violations: ["backlog_capacity"] })
    return { state: bounded, losses, retainedBytes }
}

/** Conservative encoded storage bound for retained buckets and their live dedupe checkpoints. */
export function attemptBacklogStorageBytes(state: UsageAttemptOutboxState): number {
    return measuredTotalBytes(measureAttemptBacklog(state))
}

function measuredTotalBytes(measured: {
    readonly fixedBytes: number
    readonly bytesByBucket: ReadonlyMap<string, number>
}): number {
    let bytes = measured.fixedBytes
    for (const cost of measured.bytesByBucket.values()) bytes += cost
    return bytes
}

/**
 * The same bound, split into its fixed part and one cost per retained bucket.
 *
 * A bucket's encoded cost depends only on its own checkpoints and claims, so the
 * FIFO bound accumulates it instead of reserializing the whole prefix once per
 * candidate. The two forms are the same number by construction.
 */
function measureAttemptBacklog(state: UsageAttemptOutboxState): {
    readonly fixedBytes: number
    readonly bytesByBucket: ReadonlyMap<string, number>
} {
    const checkpointsByBucket = new Map<string, Record<string, UsageAttemptObservationCheckpoint>>()
    for (const [attemptId, checkpoint] of Object.entries(state.observationRevisions)) {
        const entries = checkpointsByBucket.get(checkpoint.bucketId) ?? {}
        entries[attemptId] = checkpoint
        checkpointsByBucket.set(checkpoint.bucketId, entries)
    }
    const claimsByBucket = new Map<string, Record<string, string>>()
    for (const [logicalRequestId, bucketId] of Object.entries(state.logicalClaims)) {
        const entries = claimsByBucket.get(bucketId) ?? {}
        entries[logicalRequestId] = bucketId
        claimsByBucket.set(bucketId, entries)
    }
    const buckets = [...state.buckets.sealed, ...(state.buckets.open ? [state.buckets.open] : [])]
    const fixed = {
        policyGeneration: state.policyGeneration,
        pacing: state.pacing,
        foldedShards: state.foldedShards,
        sessionClaims: state.sessionClaims,
        inflight: state.inflight,
    }
    const bytesByBucket = new Map<string, number>()
    for (const bucket of buckets) {
        bytesByBucket.set(
            bucket.bucketId,
            encodedBytes({
                bucket,
                checkpoints: checkpointsByBucket.get(bucket.bucketId) ?? {},
                logicalClaims: claimsByBucket.get(bucket.bucketId) ?? {},
            }) + 2,
        )
    }
    return { fixedBytes: encodedBytes(fixed), bytesByBucket }
}

function retainedAttemptBucketCount(state: UsageAttemptOutboxState): number {
    return state.buckets.sealed.length + (state.buckets.open ? 1 : 0)
}

function releaseAttemptBuckets(state: UsageAttemptOutboxState, released: ReadonlySet<string>): UsageAttemptOutboxState {
    const inflight = state.inflight?.bucketIds.some((bucketId) => released.has(bucketId)) ? undefined : state.inflight
    return pruneAttemptCheckpoints({
        ...state,
        buckets: {
            ...(state.buckets.open && !released.has(state.buckets.open.bucketId) ? { open: state.buckets.open } : {}),
            sealed: state.buckets.sealed.filter((bucket) => !released.has(bucket.bucketId)),
        },
        ...(inflight ? { inflight } : { inflight: undefined }),
    })
}

function pruneAttemptCheckpoints(state: UsageAttemptOutboxState): UsageAttemptOutboxState {
    const retained = new Set([
        ...state.buckets.sealed.map((bucket) => bucket.bucketId),
        ...(state.buckets.open ? [state.buckets.open.bucketId] : []),
    ])
    const revisions = Object.fromEntries(
        Object.entries(state.observationRevisions).filter(([, checkpoint]) => retained.has(checkpoint.bucketId)),
    )
    const logicalClaims = Object.fromEntries(Object.entries(state.logicalClaims).filter(([, bucketId]) => retained.has(bucketId)))
    return { ...state, observationRevisions: revisions, logicalClaims }
}

function positiveBound(value: number, label: string): number {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Usage attempt ${label} is invalid`)
    return value
}

function encodedBytes(value: unknown): number {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

export type UsageAttemptBatchDecision =
    | { readonly kind: "none" }
    | {
          readonly kind: "batch"
          readonly state: UsageAttemptOutboxState
          readonly inflight: UsageAttemptInflight
          readonly body: UsageBodyWire
          /** RFC 8785 canonical bytes: stored once, hashed, and replayed unchanged. */
          readonly bytes: Uint8Array
      }
    | {
          readonly kind: "rejected"
          readonly state: UsageAttemptOutboxState
          readonly bucketIds: readonly string[]
          readonly violations: readonly string[]
      }

export interface UsageAttemptBatchInput extends UsageBodyGrant {
    readonly now: number
    readonly requestId: string
    readonly client: UsageClientWire
    readonly random?: () => number
}

/**
 * Select the longest complete FIFO bucket prefix the contract accepts under the
 * effective grant limits (usage-contract §14). A first bucket that cannot form
 * a valid request on its own is released with its violations as loss evidence;
 * it is never split, merged or sent.
 */
export function takeUsageAttemptBatch(state: UsageAttemptOutboxState, input: UsageAttemptBatchInput): UsageAttemptBatchDecision {
    if (state.inflight || !mayStartBatch(state.pacing, input.now)) return { kind: "none" }
    const validation = { limits: input.contract, clientVersion: input.client.version }
    let selected: AttemptBucket[] = []
    let body: UsageBodyWire | undefined
    for (const bucket of state.buckets.sealed) {
        const candidate = [...selected, bucket]
        const candidateBody = buildUsageBody(candidate, input.client)
        const violations = validateUsageBodySchema(candidateBody, validation)
        if (violations.length > 0) {
            if (selected.length > 0) break
            return {
                kind: "rejected",
                bucketIds: [bucket.bucketId],
                violations: describeViolations(violations),
                state: pruneAttemptCheckpoints({
                    ...state,
                    buckets: { ...state.buckets, sealed: state.buckets.sealed.slice(1) },
                }),
            }
        }
        selected = candidate
        body = candidateBody
    }
    if (!body || selected.length === 0) return { kind: "none" }
    const bytes = canonicalUsageBodyBytes(body)
    const inflight: UsageAttemptInflight = {
        requestId: input.requestId,
        bodySha256: sha256Hex(bytes),
        bucketIds: selected.map((bucket) => bucket.bucketId),
        createdAt: input.now,
        attempts: 0,
        notBefore: input.now,
        // The body states this version, so the agent and the header are part of the same identity.
        userAgent: usageUserAgent(input.client.version),
        contract: DLINE_CONTRACT,
    }
    return {
        kind: "batch",
        inflight,
        body,
        bytes,
        state: {
            ...state,
            inflight,
            pacing: reserveAttemptInterval(state.pacing, input.contract, input.now, input.random ?? Math.random),
        },
    }
}

/** Loss-evidence tokens: the stable rejection code and the violated rule, without contract paths. */
function describeViolations(violations: readonly UsageBodyViolation[]): string[] {
    return [...new Set(violations.map((violation) => `${violation.code}:${violation.rule}`))]
}

function reserveAttemptInterval(
    pacing: ChannelPacing,
    contract: UsageBodyGrant["contract"],
    now: number,
    random: () => number,
): ChannelPacing {
    const sample = Math.min(Math.max(random(), 0), 1)
    const jitter = Math.round(sample * contract.newBatchJitterMaxMs)
    return { ...pacing, nextEligibleAt: Math.max(pacing.nextEligibleAt, now + contract.defaultIntervalMs + jitter) }
}

export function dueUsageAttemptReplay(state: UsageAttemptOutboxState, now: number): UsageAttemptInflight | undefined {
    const inflight = state.inflight
    if (!inflight || now < inflight.notBefore || isWaiting(state.pacing, now)) return undefined
    return inflight
}

export function settleUsageAttemptInflight(
    state: UsageAttemptOutboxState,
    requestId: string,
    resolution: UsageInflightResolution,
    now: number,
    /** The grant's replay horizon; see `usageReplayBudget`. */
    replayBudget: ReplayBudget,
    random: () => number = Math.random,
): UsageAttemptOutboxState {
    const inflight = state.inflight
    if (!inflight || inflight.requestId !== requestId) return state
    const { inflight: _settled, ...rest } = state
    const releaseBuckets = () =>
        pruneAttemptCheckpoints({
            ...rest,
            buckets: {
                ...state.buckets,
                sealed: state.buckets.sealed.filter((bucket) => !inflight.bucketIds.includes(bucket.bucketId)),
            },
        })
    switch (resolution.kind) {
        case "acknowledged":
            return { ...releaseBuckets(), pacing: afterAcknowledged(state.pacing, "usage", resolution.nextEligibleAt, now) }
        case "wait": {
            const pacing = afterRateLimited(state.pacing, resolution.retryAfterMs, now, random)
            // The wait moves `notBefore` only. `createdAt` is the manifest's birth: a 429 stores
            // nothing and cannot extend the service's idempotency window (usage-contract §14).
            return { ...state, inflight: { ...inflight, notBefore: pacing.waitUntil }, pacing }
        }
        case "replay": {
            const attempts = inflight.attempts + 1
            if (replayBudgetExhausted(attempts, inflight.createdAt, now, replayBudget)) return releaseBuckets()
            return {
                ...state,
                inflight: { ...inflight, attempts, notBefore: now + replayDelayMs(attempts, resolution.retryAfterMs) },
            }
        }
        case "too_large":
        case "discard":
        case "body_lost":
        case "replay_expired":
        case "replay_identity_lost":
            return releaseBuckets()
    }
}

/**
 * Keep facts across allowed-to-allowed policy revisions. A revocation calls the
 * repository reset path and advances the floor; a stale lower revision cannot
 * reopen an older admission period.
 */
export function sha256Hex(bytes: Uint8Array): string {
    return createHash("sha256").update(bytes).digest("hex")
}

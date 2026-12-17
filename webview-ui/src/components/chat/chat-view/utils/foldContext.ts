import { indexPreEditCheckpointAttachments } from "@shared/chat/drawnMessages"
import { apiFailureOf, supersededFailureIndexes } from "@shared/chat/failurePresentation"
import { parseMcpServerResponse, parseMcpToolRequest } from "@shared/chat/mcpResponseRows"
import type { CodeExecutionPresentationV1 } from "@shared/code-execution-tools"
import { isTerminalRetryFailure } from "@shared/combineErrorRetryMessages"
import type {
    CommandStatus,
    UiMessage,
    UiSayGenerateExplanation,
    UiSayHook,
    UiSaySubagentStatus,
    UiSayTool,
} from "@shared/ExtensionMessage"
import { type ImageGenerationPresentationV1, parseImageGenerationPresentation } from "@shared/image-generation"
import type { LoadCapabilityPayload } from "@shared/load-capabilities"
import type { WebFetchPresentationV1, WebSearchPresentationV1 } from "@shared/web-tools"
import type { FoldFailureKind } from "./chatRowKinds"
import type { RequestRounds } from "./messageUtils"

/**
 * Facts the fold step needs that are not carried by the grouped rows.
 *
 * Built once per render from the full message array, so the fold step stays a
 * pure function of its rows and never re-derives grouping.
 */
export interface FoldContext {
    /** Rows whose request, compaction or MCP tool failed, by the shared failure-ownership rules. */
    readonly failedTs: ReadonlySet<number>
    /** Commands with an explicit terminal status, keyed by their shared activity identity. */
    readonly commandEnds: ReadonlySet<string>
    /** Tool rows that own a pre-edit checkpoint the user checked out. */
    readonly checkedOutOwners: ReadonlySet<number>
    /** Request round of every message, indexed on the full transcript. */
    readonly rounds: RequestRounds
    /** Highest request round reached in the transcript; earlier rounds cannot still be streaming. */
    readonly latestRound?: number
}

export function buildFoldContext(messages: readonly UiMessage[], rounds: RequestRounds): FoldContext {
    let latestRound = 0
    for (const round of rounds.values()) {
        if (round > latestRound) latestRound = round
    }
    return {
        failedTs: failedRowTimestamps(messages),
        commandEnds: indexCommandEnds(messages),
        checkedOutOwners: checkedOutAttachmentOwners(messages),
        rounds,
        latestRound,
    }
}

function indexCommandEnds(messages: readonly UiMessage[]): ReadonlySet<string> {
    const ended = new Set<string>()
    for (const message of messages) {
        if ((message.say !== "command" && message.ask !== "command") || !message.activityId) continue
        // Legacy rows without a status cannot prove a kill request has settled.
        if (!message.partial && message.commandStatus !== undefined && commandState(message) !== "live") {
            ended.add(message.activityId)
        } else ended.delete(message.activityId)
    }
    return ended
}

/**
 * Failures the chat still draws.
 *
 * A request failure is either recorded on the request row or arrives as a
 * separate `api_req_failed` ask that belongs to the request it follows; the
 * backward walk hands each such ask to the request row reached next, the way
 * `supersededFailureIndexes` assigns ownership. Superseded failures are not
 * drawn, so they are left out.
 */
function failedRowTimestamps(messages: readonly UiMessage[]): ReadonlySet<number> {
    const superseded = supersededFailureIndexes(messages)
    const failed = failedMcpToolTimestamps(messages)
    let requestFailureAhead = false
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]
        if (message.type === "ask" && message.ask === "api_req_failed") requestFailureAhead = true
        const isRequest = message.say === "api_req_started"
        if (!superseded.has(index) && apiFailureOf(message, isRequest && requestFailureAhead)) failed.add(message.ts)
        if (isRequest) requestFailureAhead = false
    }
    return failed
}

/** Only an explicit result may mark its preceding tool request as failed. */
function failedMcpToolTimestamps(messages: readonly UiMessage[]): Set<number> {
    const requests = new Set<number>()
    const failed = new Set<number>()
    for (const message of messages) {
        if (parseMcpToolRequest(message)) requests.add(message.ts)
        else if (message.say === "mcp_server_response") {
            const result = parseMcpServerResponse(message.text)
            if (result.requestTs === undefined || !requests.has(result.requestTs) || result.isError === undefined) continue
            if (result.isError) failed.add(result.requestTs)
            else failed.delete(result.requestTs)
        }
    }
    return failed
}

function checkedOutAttachmentOwners(messages: readonly UiMessage[]): ReadonlySet<number> {
    const owners = new Set<number>()
    for (const [toolTs, checkpoints] of indexPreEditCheckpointAttachments(messages)) {
        if (checkpoints.some((checkpoint) => checkpoint.isCheckpointCheckedOut)) owners.add(toolTs)
    }
    return owners
}

/**
 * Whether a row is still running (`live`), ended in a failure (`failed`), or is
 * finished work (`settled`).
 *
 * `live` rows are never folded. A `failed` row folds only when it is one of the
 * work items `failedWorkKind` names; every other failure stays visible and cuts
 * the block, because an API or hook failure is the reason the turn ended rather
 * than one step inside it.
 *
 * This is the only owner of these rules. Each entry reads the same payload
 * fields, with the same precedence, as the renderer that draws the row.
 */
export type RowState = "live" | "failed" | "settled"

/** Read both the nested and the historical inline capability payload. */
export function readLoadCapability(tool: UiSayTool): LoadCapabilityPayload | undefined {
    if (tool.tool !== "loadCapability") return undefined
    return tool.loadCapability ?? (tool as unknown as LoadCapabilityPayload)
}

/** File edits whose per-block errors are drawn by DiffEditRow. */
const FILE_EDIT_TOOLS = new Set<UiSayTool["tool"]>(["editedExistingFile", "newFileCreated"])

/** Local file reads: looking at the workspace without changing it. */
const FILE_READ_TOOLS = new Set<UiSayTool["tool"]>([
    "readFile",
    "listFilesTopLevel",
    "listFilesRecursive",
    "listCodeDefinitionNames",
    "searchFiles",
    "findReferences",
])

/**
 * The countable work category a row belongs to, regardless of how it ended.
 *
 * This answers "what kind of work is this", not "did it fail". A command that
 * was cancelled is still a command; whether its stop counts as an error is a
 * separate question answered by `failedWorkKind`.
 */
function workKindOf(message: UiMessage): FoldFailureKind | undefined {
    if (parseMcpToolRequest(message)) return "mcp"
    if (message.say === "command" || message.ask === "command") return "command"
    if (message.say === "subagent" || message.say === "use_subagents" || message.ask === "use_subagents") return "subagent"
    // A browser step is driven through the browser, so it is neither a read nor a command.
    if (message.say === "browser_action" || message.say === "browser_action_launch" || message.ask === "browser_action_launch")
        return "browser"
    if (message.say === "tool" || message.ask === "tool") {
        const tool = parseJsonObject<UiSayTool>(message.text)
        if (!tool) return undefined
        const capabilityKind = readLoadCapability(tool)?.kind
        if (capabilityKind === "skill" || capabilityKind === "workflow") return capabilityKind
        // A hosted web lookup reads no workspace file, so it is counted apart from
        // `file read` and its failure is reported as its own error.
        if (tool.webFetch || tool.webSearch) return "web"
        if (tool.tool === "filesystemOperation" && tool.filesystemOperation) return "filesystem"
        if (FILE_EDIT_TOOLS.has(tool.tool)) return "edit"
        if (FILE_READ_TOOLS.has(tool.tool)) return "read"
    }
    return undefined
}

/**
 * Whether a finished row of a countable kind may join a block.
 *
 * A cancelled or interrupted command stopped without failing, so it folds like
 * finished work but is not an error. Anything still running stays out.
 */
export function isFoldableWorkEnd(message: UiMessage, context: FoldContext): boolean {
    const state = rowState(message, context)
    if (state === "settled") return true
    if (state === "live") return false
    return workKindOf(message) !== undefined
}

/**
 * Which countable work item genuinely failed, or `undefined` when the row did
 * not fail.
 *
 * A cancelled or interrupted command is not a failure: the chat draws it as
 * "Cancelled" / "Interrupted", not "Failed", so counting it as an error would
 * contradict the row. The category counts only rows the chat itself draws as
 * failed.
 */
export function failedWorkKind(message: UiMessage, context: FoldContext): FoldFailureKind | undefined {
    if (rowState(message, context) !== "failed") return undefined
    if (message.say === "command" || message.ask === "command") {
        // A cancelled or interrupted command stopped on purpose; only a real
        // failure or a non-zero exit is an error.
        const status = message.commandStatus
        if (status === "cancelled" || status === "interrupted") return undefined
        return "command"
    }
    return workKindOf(message)
}

/**
 * How many failed work items one failed row stands for.
 *
 * An edit or command row is one item. A subagent row is a whole batch, and the
 * row states how many of its agents failed, so a batch that lost two of three
 * is two errors rather than one.
 */
export function failedWorkUnits(message: UiMessage, context: FoldContext): number {
    if (failedWorkKind(message, context) !== "subagent") return 1
    const reported = parseJsonObject<UiSaySubagentStatus>(message.text)?.failures ?? 0
    // The row is counted as failed, so report at least one error even when a
    // malformed payload carries no breakdown.
    return Math.max(1, reported)
}

/**
 * Whether a low-stakes read row is an orphaned streaming preview left behind by
 * a round the transcript has already moved past.
 *
 * `ToolGroupRenderer` already skips `partial: true` low-stakes rows, so an
 * abandoned preview from a finished round draws nothing; keeping it `"live"`
 * traps its entire `ExplorationRun` outside `ActivityFold`. A partial row in
 * the latest round still stays `"live"` while streaming.
 */
function isOrphanedPartialReadPreview(message: UiMessage, context: FoldContext): boolean {
    if (message.partial !== true || message.type !== "say" || message.say !== "tool") return false
    if (workKindOf(message) !== "read") return false
    const round = context.rounds.get(message.ts)
    return round !== undefined && round > 0 && context.latestRound !== undefined && round < context.latestRound
}

export function rowState(message: UiMessage, context: FoldContext): RowState {
    if (message.partial === true) {
        return isOrphanedPartialReadPreview(message, context) ? "settled" : "live"
    }
    if (context.failedTs.has(message.ts)) return "failed"

    if (message.type === "ask") {
        switch (message.ask) {
            case "api_req_failed":
            case "mistake_limit_reached":
                return "failed"
            case "command":
                return commandState(message)
            case "use_subagents":
                return "live"
            case "tool":
                return toolRowState(message, context)
            default:
                return "settled"
        }
    }

    switch (message.say) {
        case "error":
        case "diff_error":
        case "clineignore_error":
            return "failed"
        case "error_retry":
            // A transient retry notice is followed by the retried request; only an exhausted one stays failed.
            return isTerminalRetryFailure(message) ? "failed" : "settled"
        case "command":
            return commandState(message)
        case "hook_status":
            return hookState(message)
        case "generate_explanation":
            return explanationState(message)
        // A finished batch states its own status, so it proves it ended.
        case "subagent":
            return subagentState(message)
        // The approval row is rewritten by the run that follows it, so it cannot prove anything.
        case "use_subagents":
            return "live"
        case "tool":
            return toolRowState(message, context)
        default:
            return "settled"
    }
}

/** A status outside its declared union comes from newer or malformed data; keep such a row visible. */
function unknownStatus(_status: never): RowState {
    return "live"
}

/**
 * A subagent row's own status is the batch status. `timeout` is drawn as a
 * failure, and `cancelled` stopped on purpose, so it is finished work rather
 * than an error.
 */
function subagentState(message: UiMessage): RowState {
    const payload = parseJsonObject<UiSaySubagentStatus>(message.text)
    if (!payload) return "live"
    switch (payload.status) {
        case "pending":
        case "running":
            return "live"
        case "failed":
        case "timeout":
            return "failed"
        case "completed":
        case "cancelled":
            return "settled"
        default:
            return unknownStatus(payload.status)
    }
}

function commandState(message: UiMessage): RowState {
    // CommandOutputRow draws a finished command with a non-zero exit code as failed.
    const exitedWithError = message.exitCode != null && message.exitCode !== 0
    const status: CommandStatus | undefined = message.commandStatus
    if (status === undefined) return exitedWithError ? "failed" : "settled"
    switch (status) {
        case "pending":
        case "running":
            return "live"
        case "failed":
        case "cancelled":
        case "interrupted":
            return "failed"
        case "completed":
        case "skipped":
            return exitedWithError ? "failed" : "settled"
        default:
            return unknownStatus(status)
    }
}

function hookState(message: UiMessage): RowState {
    const hook = parseJsonObject<UiSayHook>(message.text)
    if (!hook) return "settled"
    const status = hook.status
    switch (status) {
        case "running":
            return "live"
        case "failed":
        case "cancelled":
            return "failed"
        case "completed":
            return "settled"
        default:
            return unknownStatus(status)
    }
}

function explanationState(message: UiMessage): RowState {
    // ChatRow draws a row without a readable payload as still generating.
    const status: UiSayGenerateExplanation["status"] =
        parseJsonObject<UiSayGenerateExplanation>(message.text)?.status ?? "generating"
    switch (status) {
        case "generating":
            return "live"
        case "error":
            return "failed"
        case "complete":
            return "settled"
        default:
            return unknownStatus(status)
    }
}

function toolRowState(message: UiMessage, context: FoldContext): RowState {
    const imageGeneration = message.imageGeneration
    const tool = parseJsonObject<UiSayTool>(message.text)
    if (!tool) return imageGeneration ? imageGenerationState(imageGeneration) : "settled"

    switch (tool.tool) {
        case "filesystemOperation": {
            const status = tool.filesystemOperation?.status
            switch (status) {
                case undefined:
                case "pending":
                case "running":
                    return "live"
                case "failed":
                case "partial":
                case "interrupted":
                    return "failed"
                case "completed":
                case "skipped":
                case "cancelled":
                    return "settled"
                default:
                    return unknownStatus(status)
            }
        }
        case "killCommand":
            // The target command carries the durable outcome; no identity means no command matched.
            return !tool.activityId || context.commandEnds.has(tool.activityId) ? "settled" : "live"
        case "summarizeTask":
            return tool.compactionStatus ? compactionState(tool.compactionStatus) : "settled"
        case "loadCapability":
            return loadCapabilityState(readLoadCapability(tool)?.status)
        case "generateImage": {
            const presentation = imageGeneration ?? parseImageGenerationPresentation(tool.imageGeneration)
            return presentation ? imageGenerationState(presentation) : "settled"
        }
    }

    if (tool.webFetch) return webToolState(tool.webFetch)
    if (tool.webSearch) return webToolState(tool.webSearch)
    if (tool.codeExecution) return codeExecutionState(tool.codeExecution)
    if (imageGeneration) return imageGenerationState(imageGeneration)
    if (FILE_EDIT_TOOLS.has(tool.tool) && tool.blockErrors?.some((error) => Boolean(error))) return "failed"
    return "settled"
}

function compactionState(status: NonNullable<UiSayTool["compactionStatus"]>): RowState {
    switch (status) {
        case "preparing":
        case "waiting":
        case "receiving":
        case "running":
        case "retrying":
            return "live"
        case "failed":
            return "failed"
        case "completed":
            return "settled"
        default:
            return unknownStatus(status)
    }
}

function loadCapabilityState(status: LoadCapabilityPayload["status"] | undefined): RowState {
    switch (status) {
        case undefined:
        case "loading":
            return "live"
        case "failed":
            return "failed"
        case "completed":
            return "settled"
        default:
            return unknownStatus(status)
    }
}

function webToolState(presentation: WebFetchPresentationV1 | WebSearchPresentationV1): RowState {
    if (presentation.error) return "failed"
    const status = presentation.status
    switch (status) {
        case "running":
        case "deferred":
            return "live"
        case "failed":
            return "failed"
        case "completed":
            return "settled"
        default:
            return unknownStatus(status)
    }
}

function codeExecutionState(presentation: CodeExecutionPresentationV1): RowState {
    if (presentation.error) return "failed"
    const status = presentation.status
    switch (status) {
        case "running":
            return "live"
        case "failed":
            return "failed"
        case "completed":
            return "settled"
        default:
            return unknownStatus(status)
    }
}

function imageGenerationState(presentation: ImageGenerationPresentationV1): RowState {
    const status = presentation.status
    switch (status) {
        case "awaiting_approval":
        case "queued":
        case "started":
        case "preview":
            return "live"
        case "failed":
        case "rejected":
            return "failed"
        case "completed":
        case "cancelled":
            return "settled"
        default:
            return unknownStatus(status)
    }
}

function parseJsonObject<T>(text: string | undefined): T | undefined {
    if (!text) return undefined
    try {
        const value: unknown = JSON.parse(text)
        return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as T) : undefined
    } catch {
        return undefined
    }
}

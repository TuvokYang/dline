import type { FilesystemApprovalAction } from "@shared/AutoApprovalSettings"
import { parseMcpToolRequest } from "@shared/chat/mcpResponseRows"
import { readCommandRow } from "@shared/commandRow"
import type { UiAskUseMcpServer, UiMessage, UiSayBrowserAction, UiSaySubagentStatus, UiSayTool } from "@shared/ExtensionMessage"
import { translateUi, type UiTranslator } from "@/i18n/messages"
import type { ActivityFold, FoldFailureKind } from "./chatRowKinds"
import { readLoadCapability } from "./foldContext"

const englishUi: UiTranslator = (key, ...args) => translateUi("en", key, ...args)

/**
 * What a block did, by the verb a reader cares about.
 *
 * A single "tool calls" total hides the only distinction that matters in a
 * transcript: whether the model looked at something, changed something, ran
 * something, or delegated to an agent. Each kind is counted on its own so a
 * header can never report a subagent as a tool call. A hosted web lookup and a
 * browser step are kinds of their own rather than reads: neither one touches a
 * workspace file. Reaching outside the workspace is not a kind either; it
 * qualifies only the file and command kinds.
 */
export type FoldWorkKind = (typeof WORK_KINDS)[number]

/**
 * Facts a fold header states about its members.
 *
 * Only facts present in the members and their attached checkpoints are
 * counted. The fold records its distinct request rounds when it is built.
 */
export interface ActivityFoldSummary {
    /** Distinct request rounds in the block. */
    readonly rounds?: number
    /** Total attempted work by kind, including its failed subset. */
    readonly work: ReadonlyMap<FoldWorkKind, number>
    /**
     * How much of each kind reached outside the workspace, by kind.
     *
     * External reach is a property of a read, a write or a command, never a peer
     * category: "12 read (3 external)" says the reads went outside, while a
     * separate `external` tally would make a reader add it to the total.
     */
    readonly external: ReadonlyMap<ExternalKind, number>
    /** Which built-in tool each read, write and other count came from, for the tooltip. */
    readonly tools: ReadonlyMap<string, number>
    /**
     * Named subagents the block ran, in the order they first appear, with how many
     * agents of that name. A batch names its agents so the header can say what ran
     * instead of only how many.
     */
    readonly subagents: ReadonlyMap<string, number>
    /** Distinct MCP services and total tool calls, including the failed subset. */
    readonly mcp?: { readonly servers: number; readonly tools: number; readonly failed: number }
    readonly skills?: { readonly count: number; readonly calls: number; readonly failed: number }
    readonly filesystem?: {
        readonly operations: ReadonlyMap<FilesystemApprovalAction, number>
        readonly failed: number
        readonly cancelled: number
    }
    readonly workflows: number
    readonly checkpoints: number
    /** Reasoning blocks the model streamed in the folded rounds. */
    readonly thoughts: number
    readonly assistantMessages: number
    /**
     * Members that ended in failure, by work category. Only countable work is
     * reported; a failure that keeps its row visible is not part of the block and
     * so is never counted here.
     */
    readonly failures: ReadonlyMap<FoldFailureKind, number>
}

/** Reads: looking without changing anything. */
const READ_TOOLS = new Set([
    "readFile",
    "listFilesTopLevel",
    "listFilesRecursive",
    "listCodeDefinitionNames",
    "searchFiles",
    "findReferences",
])

/**
 * Writes: every tool that changes the workspace.
 *
 * Deleting and renaming are as destructive as a diff, so they are writes rather
 * than falling through to an unrelated bucket.
 */
const WRITE_TOOLS = new Set(["editedExistingFile", "newFileCreated", "fileDeleted", "renameSymbol", "replaceText", "applyPatch"])

/**
 * Hosted web lookups.
 *
 * A fetch or a search leaves the machine, but it reads no workspace file, so it
 * is counted apart from `file read` instead of being folded into it.
 */
const WEB_TOOLS = new Set(["webFetch", "webSearch"])
/** Reads that leave the workspace: a definition or reference lookup in another tree. */
const EXTERNAL_READ_TOOLS = new Set(["findReferences"])
/** Hosted execution: the verb is running something, and it runs outside the workspace. */
const EXTERNAL_COMMAND_TOOLS = new Set(["codeExecution"])

/** Tools that render as an assistant update rather than as work. */
const ASSISTANT_TOOLS = new Set(["actModeRespond", "statusUpdate"])

export interface FoldSummaryContext {
    /** Directories a command may run in and still be inside the workspace. */
    readonly workspaceRoots?: readonly string[]
}

export function summarizeActivityFold(
    fold: ActivityFold,
    checkpointAttachments: ReadonlyMap<number, readonly UiMessage[]>,
    context: FoldSummaryContext = {},
): ActivityFoldSummary {
    const work = new Map<FoldWorkKind, number>()
    const external = new Map<ExternalKind, number>()
    const tools = new Map<string, number>()
    const subagents = new Map<string, number>()
    const failures = fold._failures ?? new Map<FoldFailureKind, number>()
    const mcpServers = new Set<string>()
    const capabilityCalls = new Set<number>()
    const operations = new Map<FilesystemApprovalAction, number>()
    let cancelled = 0
    const skillNames = new Set<string>()
    const workflowNames = new Set<string>()
    let skillCalls = 0
    let failedSkills = 0
    let mcpTools = 0
    let checkpoints = 0
    let thoughts = 0
    let assistantMessages = 0

    for (const member of fold) {
        checkpoints += checkpointAttachments.get(member.ts)?.length ?? 0
        const mcpTool = parseMcpToolRequest(member)
        if (mcpTool) {
            mcpServers.add(mcpTool.serverName)
            mcpTools += 1
            count(tools, `${mcpTool.serverName}:${mcpTool.toolName}`)
            continue
        }
        // Failures are a subset of each category's total, as they are for MCP.
        // Count every member once; the fold already owns its failure outcome.
        if (member.say === "checkpoint_created") checkpoints += 1
        else if (member.say === "reasoning") thoughts += 1
        else if (member.say === "command" || member.ask === "command") {
            count(work, "command")
            // A command that runs outside every workspace root reached outside the
            // workspace; the row states its directory, so this is a fact, not a guess.
            if (runsOutsideWorkspace(member, context.workspaceRoots)) count(external, "command")
        } else if (member.say === "text") assistantMessages += 1
        else if (member.say === "subagent" || member.say === "use_subagents") {
            countSubagents(member, work, subagents)
        } else if (member.ask === "change_todo_list") {
            count(work, "todo")
            count(tools, member.ask)
        } else if (member.say === "tool" || member.ask === "tool") {
            const tool = parseJson<UiSayTool>(member.text)
            const name = tool?.tool
            if (typeof name !== "string") continue
            if (name === "filesystemOperation" && tool?.filesystemOperation) {
                // A directory tree is one call, regardless of how many entries it changed.
                const { operation, status } = tool.filesystemOperation
                count(operations, operation)
                if (status === "cancelled") cancelled++
                count(tools, `${name}:${operation}`)
                continue
            }
            const capability = tool && readLoadCapability(tool)
            if (capability && (capability.kind === "skill" || capability.kind === "workflow")) {
                if (
                    member.type !== "say" ||
                    member.partial === true ||
                    (capability.status !== "completed" && capability.status !== "failed") ||
                    capabilityCalls.has(member.ts)
                ) {
                    continue
                }
                // The handler uses the same block timestamp for preview and result.
                capabilityCalls.add(member.ts)
                const identity = capability.name?.trim()
                if (capability.kind === "skill") {
                    if (identity) skillNames.add(identity)
                    skillCalls++
                    if (capability.status === "failed") failedSkills++
                } else if (identity) {
                    workflowNames.add(identity)
                }
                count(tools, `load_${capability.kind}`)
                continue
            }
            // An orphaned partial low-stakes read preview from a past round renders
            // nothing in ToolGroupRenderer, so do not inflate the fold's read tally.
            if (member.partial === true && member.say === "tool" && READ_TOOLS.has(name)) continue
            // An assistant update is prose the model wrote, not work it performed,
            // so it is counted as a message and never as a tool call.
            if (ASSISTANT_TOOLS.has(name)) {
                assistantMessages += 1
                continue
            }
            if (name === "focusChainChanged") {
                count(work, "todo")
                count(tools, "change_todo_list")
                continue
            }
            count(tools, name)
            if (name === "summarizeTask") count(work, "compaction")
            else if (READ_TOOLS.has(name)) {
                count(work, "read")
                if (EXTERNAL_READ_TOOLS.has(name)) count(external, "read")
            } else if (WRITE_TOOLS.has(name)) count(work, "write")
            else if (WEB_TOOLS.has(name)) count(work, "web")
            else if (EXTERNAL_COMMAND_TOOLS.has(name)) {
                // Hosted execution runs elsewhere, so it is a command that reached
                // outside the workspace rather than a category of its own.
                count(work, "command")
                count(external, "command")
            } else count(work, "other")
        } else {
            const mcp = mcpCallName(member)
            if (mcp) {
                // A server call is neither a workspace file operation nor a shell
                // command, so it is neither a `file read` nor external.
                count(tools, mcp)
                count(work, "other")
                continue
            }
            const browser = browserStepName(member)
            if (browser) {
                // A browser step is driven through the browser, not through a file.
                count(tools, browser)
                count(work, "browser")
            }
        }
    }
    const rounds = fold._roundCount
    const mcp = mcpTools > 0 ? { servers: mcpServers.size, tools: mcpTools, failed: failures.get("mcp") ?? 0 } : undefined
    const skills = skillCalls > 0 ? { count: skillNames.size, calls: skillCalls, failed: failedSkills } : undefined
    return {
        rounds,
        work,
        external,
        tools,
        subagents,
        mcp,
        skills,
        filesystem: operations.size ? { operations, failed: failures.get("filesystem") ?? 0, cancelled } : undefined,
        workflows: workflowNames.size,
        checkpoints,
        thoughts,
        assistantMessages,
        failures,
    }
}

/**
 * Count the agents a subagent row ran.
 *
 * A batch states its own total, and its items name the agent each one bound. A
 * row without a readable payload still counts as one delegation, so the header
 * never drops work that happened.
 */
function countSubagents(message: UiMessage, work: Map<FoldWorkKind, number>, subagents: Map<string, number>): void {
    const payload = parseJson<Partial<UiSaySubagentStatus>>(message.text)
    const items = Array.isArray(payload?.items) ? payload.items : []
    const total = items.length > 0 ? items.length : Math.max(1, numberOr(payload?.total, 1))
    count(work, "subagent", total)
    if (items.length === 0) {
        count(subagents, "subagent")
        return
    }
    for (const item of items) count(subagents, item.subagentName ?? "subagent")
}

function count<T>(counter: Map<T, number>, key: T, by = 1): void {
    counter.set(key, (counter.get(key) ?? 0) + by)
}

/**
 * Whether a command row states a directory outside every workspace root.
 *
 * The row appends its working directory after the command line, so the block can
 * tell a command that reached outside the workspace from one that stayed in it.
 * A row without the marker is a command from before the directory was recorded,
 * and an unknown directory is never reported as external: a reader must not see
 * a figure the row does not support.
 */
function runsOutsideWorkspace(message: UiMessage, roots: readonly string[] | undefined): boolean {
    const workingDirectory = readCommandRow(message).workingDirectory
    if (workingDirectory === undefined || !roots || roots.length === 0) return false
    const from = normalizeDirectory(workingDirectory)
    return !roots.some((root) => isSameOrInside(from, normalizeDirectory(root)))
}

/** Windows accepts either separator, and a trailing one does not change the directory. */
function normalizeDirectory(directory: string): string {
    return directory.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
}

/** Windows paths compare case-insensitively; a sibling with a shared prefix is not inside. */
function isSameOrInside(directory: string, root: string): boolean {
    return directory === root || directory.startsWith(`${root}/`)
}

/** The request row is the call; its response row is not counted again. */
function mcpCallName(message: UiMessage): string | undefined {
    if (message.ask !== "use_mcp_server" && message.say !== "use_mcp_server") return undefined
    const use = parseJson<Partial<UiAskUseMcpServer>>(message.text)
    if (typeof use?.serverName !== "string") return undefined
    const target = use.type === "access_mcp_resource" ? "resource" : use.toolName
    return typeof target === "string" ? `${use.serverName}:${target}` : undefined
}

/** A launch and each later action are browser steps; their result rows are not. */
function browserStepName(message: UiMessage): string | undefined {
    if (message.say === "browser_action_launch" || message.ask === "browser_action_launch") return "browser:launch"
    if (message.say !== "browser_action") return undefined
    const action = parseJson<Partial<UiSayBrowserAction>>(message.text)?.action
    return typeof action === "string" ? `browser:${action}` : undefined
}

/**
 * One-line header text, such as
 * `2 rounds · 8 file read (3 external) · 2 file edit · 4 cmd · 1 subagent`.
 */
export function describeActivityFold(summary: ActivityFoldSummary, t: UiTranslator = englishUi): string {
    return describeActivityFoldParts(summary, t)
        .map((part) => part.text)
        .join(" · ")
}

/** One stated fact about a block, and whether it includes failed work. */
export interface ActivityFoldPart {
    /** Stable presentation identity, independent of translated text and changing counts. */
    readonly kind:
        | "rounds"
        | "filesystem"
        | "mcp"
        | "skills"
        | "workflows"
        | `work.${FoldWorkKind}`
        | "thoughts"
        | "checkpoints"
        | "messages"
        | "finished"
    readonly text: string
    readonly isFailure: boolean
}

/**
 * The verb each kind states, in the order a reader scans for it, with the form a
 * count of more than one uses.
 *
 * A label names what happened to what: `file read` and `file edit` say a file was
 * touched, `cmd` says a shell ran, `subagent` says work was delegated, and
 * `web tools` and `browser` say the request left the machine through a remote
 * tool rather than through a local one. Reaching outside the workspace is not a
 * kind: it qualifies only the local file and command kinds, which is why
 * `ExternalKind` below is narrower than this list.
 */
const WORK_KINDS = ["read", "write", "command", "subagent", "web", "browser", "compaction", "todo", "other"] as const

/**
 * The kinds a workspace boundary can qualify.
 *
 * Only a file operation or a command carries a directory, so only those can be outside the
 * workspace. A web tool or a subagent is not a local operation, and calling one "external" would
 * describe the tool rather than where it ran.
 */
function canBeExternal(kind: FoldWorkKind) {
    return kind === "read" || kind === "write" || kind === "command"
}

type ExternalKind = Extract<FoldWorkKind, "read" | "write" | "command">

/**
 * One fact per work category, with external reach and failures kept inline.
 * The renderer can emphasize categories with failures without parsing text.
 */
export function describeActivityFoldParts(summary: ActivityFoldSummary, t: UiTranslator = englishUi): ActivityFoldPart[] {
    const parts: ActivityFoldPart[] = []
    if (summary.rounds)
        parts.push({ kind: "rounds", text: t("chatInput.fold.rounds", { count: summary.rounds }), isFailure: false })
    for (const kind of WORK_KINDS) {
        const count = summary.work.get(kind) ?? 0
        if (count === 0) continue
        const work = t(`chatInput.fold.work.${kind}`, { count })
        const external = canBeExternal(kind) ? (summary.external.get(kind) ?? 0) : 0
        const failureKind = FAILURE_KIND[kind]
        const failed = failureKind ? (summary.failures.get(failureKind) ?? 0) : 0
        parts.push({
            kind: `work.${kind}`,
            text: describeWork(work, external, failed, t),
            isFailure: failed > 0,
        })
    }
    if (summary.filesystem) {
        parts.push({
            kind: "filesystem",
            text: t("chatInput.fold.filesystem", summary.filesystem),
            isFailure: summary.filesystem.failed > 0,
        })
    }
    if (summary.mcp) {
        parts.push({ kind: "mcp", text: t("chatInput.fold.mcp", summary.mcp), isFailure: summary.mcp.failed > 0 })
    }
    if (summary.skills) {
        parts.push({ kind: "skills", text: t("chatInput.fold.skills", summary.skills), isFailure: summary.skills.failed > 0 })
    }
    if (summary.workflows > 0) {
        parts.push({
            kind: "workflows",
            text: t("chatInput.fold.workflows", { count: summary.workflows }),
            isFailure: (summary.failures.get("workflow") ?? 0) > 0,
        })
    }
    const otherFacts = [
        [summary.thoughts, "thoughts"],
        [summary.checkpoints, "checkpoints"],
        [summary.assistantMessages, "messages"],
    ] as const
    for (const [count, kind] of otherFacts) {
        if (count !== 0) parts.push({ kind, text: t(`chatInput.fold.${kind}`, { count }), isFailure: false })
    }
    return parts.length > 0 ? parts : [{ kind: "finished", text: t("chatInput.fold.finished"), isFailure: false }]
}

const FAILURE_KIND: Readonly<Partial<Record<FoldWorkKind, FoldFailureKind>>> = {
    read: "read",
    write: "edit",
    command: "command",
    subagent: "subagent",
    web: "web",
    browser: "browser",
}

function describeWork(work: string, external: number, failed: number, t: UiTranslator): string {
    if (failed > 0) {
        return external > 0
            ? t("chatInput.fold.withExternalFailures", { work, external, failed })
            : t("chatInput.fold.withFailures", { work, failed })
    }
    return external > 0 ? t("chatInput.fold.withExternal", { work, external }) : work
}

/** Tool names with their counts, for the header's tooltip. */
export function describeToolCalls(summary: ActivityFoldSummary): string {
    return Array.from(summary.tools, ([name, count]) => `${name} ×${count}`).join(", ")
}

/**
 * What the block did, spelled out for the tooltip: which tools, which agents,
 * and which outside destination the external count came from.
 */
export function describeFoldDetail(summary: ActivityFoldSummary, t: UiTranslator = englishUi): string | undefined {
    const lines: string[] = []
    const tools = describeToolCalls(summary)
    if (tools) lines.push(tools)
    const agents = Array.from(summary.subagents, ([name, count]) => `${name} ×${count}`).join(", ")
    if (agents) lines.push(t("chatInput.fold.subagents", { agents }))
    const outside = Array.from(summary.external, ([kind, count]) => `${t(`chatInput.fold.kind.${kind}`)} ×${count}`).join(", ")
    if (outside) lines.push(t("chatInput.fold.external", { work: outside }))
    return lines.length > 0 ? lines.join("\n") : undefined
}

function numberOr(value: unknown, fallback: number): number {
    return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function parseJson<T>(text: string | undefined): T | undefined {
    try {
        const value: unknown = JSON.parse(text ?? "")
        return value !== null && typeof value === "object" ? (value as T) : undefined
    } catch {
        return undefined
    }
}

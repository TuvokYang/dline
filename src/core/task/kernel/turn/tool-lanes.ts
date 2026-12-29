import { KernelToolId } from "./tool-identities"

/**
 * Exclusivity lanes for concurrent tool execution.
 *
 * A lane names a resource that cannot be shared by two executions at the same
 * time. Concurrency eligibility is a resource question, not a read/write one:
 * two writes to different paths still collide, because the editor they drive is
 * a single Task-level instance holding per-edit state.
 *
 * Resource keys such as MCP server names and file paths are not enumerable
 * ahead of time.
 */
export type ToolLane = string

/** The shared DiffViewProvider instance and its mutable per-edit state. */
export const LANE_DIFF_EDITOR = "diff-editor"

/** Tree mutations exclude other file edits even when their declared paths differ. */
export const LANE_FILESYSTEM = "filesystem"

/** Serialize publications to a task's preview store. */
const LANE_PREVIEW = "preview"

/** The shared browser session, which unrelated tools also close and replace. */
export const LANE_BROWSER_SESSION = "browser-session"

/** Only commands sharing the visible VS Code terminal require this lane. */
export const LANE_FOREGROUND_TERMINAL = "foreground-terminal"

/** The single user-interaction slot the reducer permits. */
export const LANE_USER_INTERACTION = "user-interaction"

/**
 * The hub-wide MCP pending-notification queue.
 *
 * `McpHub.getPendingNotifications()` copies and clears one array shared by every
 * server, and each MCP call drains it around its own request. A per-server lane
 * alone is therefore not enough: a call to server A would consume notifications
 * emitted for a concurrent call to server B. Until the queue is per-server, MCP
 * calls that drain it hold this lane as well.
 */
export const LANE_MCP_NOTIFICATIONS = "mcp-notifications"

/** Conservative lane for write fan-out whose final targets are discovered at execution time. */
export const LANE_DYNAMIC_WRITE_FANOUT = "dynamic-write-fanout"

/** Only reads updating the same file's counter need to wait for one another. */
const LANE_FILE_READ_ACCOUNTING = "file-read-accounting"

/** One MCP server connection, which serialises its own request stream. */
export function mcpServerLane(serverName: string): ToolLane {
    return `mcp-server:${serverName}`
}

/** One canonical write path, so two edits of the same file cannot interleave. */
export function writePathLane(canonicalPath: string): ToolLane {
    return `write-path:${canonicalPath}`
}

/**
 * Runtime facts a tool block contributes to its own lane set.
 *
 * These are read from the block's parameters by the caller. The lane function
 * stays pure and does not resolve paths or inspect the workspace itself.
 */
export interface ToolLaneContext {
    /** Resolved MCP server name, for tools that address one server. */
    mcpServerName?: string
    /** Lexical absolute path, normalized like the read handler's cache key. */
    readCacheKey?: string
    /** Explicit background commands and Background Exec each use an independent process. */
    standaloneTerminal?: boolean
    /**
     * Canonical absolute write paths this execution will modify.
     *
     * A list rather than a single path because apply_patch, replace_text and
     * rename each modify several files in one invocation. A single path would
     * leave the second and later files unprotected, and the shared diff-editor
     * lane would be hiding that rather than solving it.
     */
    canonicalWritePaths?: readonly string[]
    /** Value-only keys for a tool whose static lane also excludes path aliases. */
    declaredWritePaths?: readonly string[]
    /** Fall back to one global write lane when canonical targets cannot be confirmed. */
    conservativeWriteFanout?: boolean
}

/** Minimal structural input accepted by the pure lane resolver. */
export interface ToolLaneBlock {
    name: string
    params?: Record<string, unknown>
}

/** Derive lane context from one finalized tool block without touching its target. */
export function resolveLaneContext(tool: ToolLaneBlock): ToolLaneContext {
    const serverName = tool.params?.server_name
    return {
        mcpServerName: typeof serverName === "string" ? serverName : undefined,
    }
}

/**
 * Lanes held by every built-in tool, before runtime context is applied.
 *
 * A tool absent from this map holds no static lane; it may still acquire a
 * parameterised lane through its context. Read-only tools are deliberately
 * absent — they are the tools that may overlap freely.
 */
const STATIC_LANES: Partial<Record<KernelToolId, readonly ToolLane[]>> = {
    // Every file-editing tool drives the one shared DiffViewProvider. Its
    // open() overwrites editType, originalContent and isEditing, so two edits
    // corrupt each other even when their paths differ.
    [KernelToolId.FILE_NEW]: [LANE_DIFF_EDITOR, LANE_FILESYSTEM],
    [KernelToolId.FILE_EDIT]: [LANE_DIFF_EDITOR, LANE_FILESYSTEM],
    [KernelToolId.NEW_RULE]: [LANE_DIFF_EDITOR, LANE_FILESYSTEM],
    [KernelToolId.APPLY_PATCH]: [LANE_DIFF_EDITOR, LANE_FILESYSTEM],
    [KernelToolId.REPLACE_TEXT]: [LANE_DIFF_EDITOR, LANE_DYNAMIC_WRITE_FANOUT, LANE_FILESYSTEM],
    [KernelToolId.RENAME]: [LANE_DIFF_EDITOR, LANE_DYNAMIC_WRITE_FANOUT, LANE_FILESYSTEM],
    [KernelToolId.FILESYSTEM_OPERATION]: [LANE_FILESYSTEM],
    [KernelToolId.PREVIEW]: [LANE_PREVIEW],
    [KernelToolId.LEGACY_RENDER_UI]: [LANE_PREVIEW],

    // The browser handler reassigns config.services.browserSession on launch,
    // so a concurrent action would address a session that no longer exists.
    [KernelToolId.BROWSER]: [LANE_BROWSER_SESSION],

    // MCP calls drain the hub-wide notification queue around their request.
    [KernelToolId.MCP_USE]: [LANE_MCP_NOTIFICATIONS],

    // Turn-ending and conversational tools occupy the one interaction slot.
    [KernelToolId.ATTEMPT]: [LANE_USER_INTERACTION],
    [KernelToolId.ASK]: [LANE_USER_INTERACTION],
    [KernelToolId.MAKE_PLAN]: [LANE_USER_INTERACTION],
    [KernelToolId.QNA_RESPOND]: [LANE_USER_INTERACTION],
    [KernelToolId.GENERATE_REPORT]: [LANE_USER_INTERACTION],
    [KernelToolId.WORKING_RESPOND]: [LANE_USER_INTERACTION],
    [KernelToolId.LEGACY_ACT_MODE_RESPOND]: [LANE_USER_INTERACTION],
    [KernelToolId.PHASE_REPORT]: [LANE_USER_INTERACTION],
    [KernelToolId.LEGACY_STATUS_UPDATE]: [LANE_USER_INTERACTION],
    [KernelToolId.NEW_TASK]: [LANE_USER_INTERACTION],
    [KernelToolId.SPAWN_TASK]: [LANE_USER_INTERACTION],
    [KernelToolId.REPORT_BUG]: [LANE_USER_INTERACTION],
    [KernelToolId.CONDENSE]: [LANE_USER_INTERACTION],
    [KernelToolId.SUMMARIZE_TASK]: [LANE_USER_INTERACTION],

    // The focus chain rewrites the one shared todo list.
    [KernelToolId.TODO]: [LANE_USER_INTERACTION],
    [KernelToolId.CHANGE_TODO_LIST]: [LANE_USER_INTERACTION],
}

/**
 * Resolve every lane a tool execution must hold exclusively.
 *
 * @param toolName Registered tool identity.
 * @param context Runtime facts read from the block's parameters.
 * @returns Lanes to acquire; empty when the tool may overlap freely.
 */
export function resolveToolLanes(toolName: string, context: ToolLaneContext = {}): ToolLane[] {
    const lanes = new Set<ToolLane>(STATIC_LANES[toolName as KernelToolId] ?? [])

    if (toolName === KernelToolId.BASH && !context.standaloneTerminal) lanes.add(LANE_FOREGROUND_TERMINAL)
    if (toolName === KernelToolId.FILE_READ) {
        const key = context.readCacheKey
        lanes.add(key ? `${LANE_FILE_READ_ACCOUNTING}:${key}` : LANE_FILE_READ_ACCOUNTING)
    }
    if (context.mcpServerName) {
        lanes.add(mcpServerLane(context.mcpServerName))
    }
    for (const writePath of [...(context.canonicalWritePaths ?? []), ...(context.declaredWritePaths ?? [])]) {
        if (writePath) {
            lanes.add(writePathLane(writePath))
        }
    }
    if (context.conservativeWriteFanout) lanes.add(LANE_DYNAMIC_WRITE_FANOUT)

    return Array.from(lanes)
}

/**
 * Whether two lane sets may execute concurrently.
 *
 * @param a Lanes held by one execution.
 * @param b Lanes held by another execution.
 * @returns True when the two sets are disjoint.
 */
export function lanesAreCompatible(a: readonly ToolLane[], b: readonly ToolLane[]): boolean {
    if (a.length === 0 || b.length === 0) {
        return true
    }
    const held = new Set(a)
    return !b.some((lane) => held.has(lane))
}

/**
 * Tools that acquire an MCP server lane once their server name is known.
 *
 * The lane is parameterised, so a tool listed here resolves to no static lane
 * and depends on its context. Declaring the dependency explicitly lets the
 * coverage check distinguish "freely concurrent" from "context supplies it".
 */
export const MCP_SCOPED_TOOLS: ReadonlySet<KernelToolId> = new Set([KernelToolId.MCP_USE, KernelToolId.MCP_ACCESS])

/**
 * Tools that acquire a write-path lane once their path is resolved.
 *
 * These already hold the diff-editor lane; the path lane additionally prevents
 * two edits of the same file from being ordered arbitrarily against each other
 * once the editor itself stops being the bottleneck.
 */
export const PATH_SCOPED_TOOLS: ReadonlySet<KernelToolId> = new Set([
    KernelToolId.FILESYSTEM_OPERATION,
    KernelToolId.FILE_NEW,
    KernelToolId.FILE_EDIT,
    KernelToolId.NEW_RULE,
    KernelToolId.APPLY_PATCH,
    KernelToolId.REPLACE_TEXT,
    KernelToolId.RENAME,
])

/**
 * Tools that are free of exclusivity constraints.
 *
 * These calls need no exclusive resource at turn admission. Their own capacity
 * limits and per-invocation ownership still apply.
 */
export const UNRESTRICTED_TOOLS: ReadonlySet<KernelToolId> = new Set([
    // Cancellation targets one activity and never acquires a terminal.
    KernelToolId.KILL_COMMAND,
    // Both entry points acquire the same task-wide budget per child, not per batch.
    KernelToolId.USE_SUBAGENT,
    KernelToolId.USE_SUBAGENTS,
    KernelToolId.LEGACY_READ_PREVIEW,
    KernelToolId.SEARCH,
    KernelToolId.LIST_FILES,
    KernelToolId.LIST_CODE_DEF,
    KernelToolId.FIND_REFERENCES,
    KernelToolId.WEB_FETCH,
    KernelToolId.WEB_SEARCH,
    KernelToolId.MCP_DOCS,
    KernelToolId.LOAD_MCP,
    KernelToolId.LOAD_SKILL,
    KernelToolId.LOAD_WORKFLOW,
    KernelToolId.GENERATE_EXPLANATION,
    KernelToolId.GENERATE_IMAGE,
])

/**
 * Whether a tool's lane assignment has been declared.
 *
 * Every registered tool must be classified, so that adding one is a deliberate
 * decision about what it may run beside rather than an omission.
 *
 * @param toolName Registered tool identity.
 * @returns True when the tool holds a static lane, resolves a parameterised
 *   one, or is explicitly declared unrestricted.
 */
export function hasDeclaredLaneAssignment(toolName: string): boolean {
    const tool = toolName as KernelToolId
    return (
        tool === KernelToolId.BASH ||
        tool === KernelToolId.FILE_READ ||
        STATIC_LANES[tool] !== undefined ||
        MCP_SCOPED_TOOLS.has(tool) ||
        PATH_SCOPED_TOOLS.has(tool) ||
        UNRESTRICTED_TOOLS.has(tool)
    )
}

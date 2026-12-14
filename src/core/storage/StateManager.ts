import { PROVIDER_API_KEY_MAP, readApiProfiles } from "@core/controller/file/getApiProfiles"
import { type AutoApprovalSettings, DEFAULT_AUTO_APPROVAL_SETTINGS } from "@shared/AutoApprovalSettings"
import type { ApiConfiguration } from "@shared/api"
import type { ApiConfigurationScope, ResolvedApiConfiguration } from "@shared/api-configuration-scope"
import { type AwayPreferencePatch, isAwayPreference } from "@shared/away"
import type { HistoryItem } from "@shared/HistoryItem"
import {
    type GlobalState,
    type GlobalStateAndSettings,
    type GlobalStateAndSettingsKey,
    getDefaultValue,
    isSecretKey,
    isSettingsKey,
    type LocalState,
    type LocalStateKey,
    type RemoteConfigFields,
    type SecretKey,
    SecretKeys,
    type Secrets,
    type Settings,
    type SettingsKey,
    SettingsKeys,
} from "@shared/storage/state-keys"
import type { StorageContext } from "@shared/storage/storage-context"
import { taskServiceTierOverrideFromFields } from "@shared/task-provider-overrides"
import { taskReasoningOverrideFromFields } from "@shared/task-reasoning"
import { DEFAULT_UI_LANGUAGE_PREFERENCE, normalizeUiLanguagePreference, type UiLanguagePreference } from "@shared/UiLanguage"
import deepEqual from "fast-deep-equal"
import { initializeDistinctId } from "@/services/logging/distinctId"
import { recordPerfPhase } from "@/services/telemetry/instrumentation/duration-recorder"
import { PerfDomain } from "@/services/telemetry/instrumentation/perf-domains"
import { Logger } from "@/shared/services/Logger"
import { fileExistsAtPath } from "@/utils/fs"
import { AgentConfigLoader } from "../task/tools/subagent/AgentConfigLoader"
import { readTaskSettingsFromStorage, writeTaskSettingsToStorage } from "./disk"
import { STATE_MANAGER_NOT_INITIALIZED } from "./error-messages"
import { cleanupLegacyGlobalState } from "./globalstatecleanup"
import {
    attributeSlowestStore,
    classifyDirtyScope,
    type FlushStoreCosts,
    type PersistenceStore,
    type StoreCostSample,
} from "./persistence-attribution"
import { filterAllowedRemoteConfigFields } from "./remote-config/utils"
import { cleanupRemovedSettings, findRemovedSettingsKeys } from "./removed-settings-keys"
import {
    getAccountApiKey,
    getAccountId,
    getFirebaseAccountId,
    getWandbApiKey,
    setAccountApiKey,
    setAccountId,
    setFirebaseAccountId,
    setWandbApiKey,
} from "./secrets"
import type { CapabilityScope } from "./settings/capability-toggle-scopes"
import { SettingsRepository } from "./settings/SettingsRepository"
import {
    SETTINGS_MIGRATION_VERSION,
    SETTINGS_MIGRATION_VERSION_KEY,
    type SettingsCommit,
    type SettingsSnapshot,
} from "./settings/settings-types"
import { openTaskHistory, TaskHistory } from "./TaskHistory"
import { importLegacyTaskHistory } from "./task-history-import"
import { readGlobalStateFromStorage, readSecretsFromStorage, readWorkspaceStateFromStorage } from "./utils/state-helpers"
export interface PersistenceErrorEvent {
    error: Error
}

interface ProfileBinding {
    profileId?: string
    profileName?: string
}

interface ProfileBindings {
    plan?: ProfileBinding
    act?: ProfileBinding
}

export type StateSyncEvent =
    | { readonly source: "settings"; readonly commit: SettingsCommit }
    | { readonly source: "task_history" }

/**
 * Attempts allowed when reading the task history back after a disk change.
 *
 * The read can fail while another process is mid-commit. Giving up on the
 * first failure would strand a cross-window update until an unrelated change
 * happened to arrive, so a few attempts are made before the refresh is
 * abandoned.
 */
const TASK_HISTORY_REFRESH_MAX_ATTEMPTS = 3

/** Base delay between refresh attempts; the wait grows with each attempt. */
const TASK_HISTORY_REFRESH_RETRY_MS = 200

/**
 * In-memory state manager for fast state access.
 * Provides immediate reads/writes with async disk persistence.
 *
 * All persistent storage is backed by file-based stores via StorageContext.
 * This is shared across all platforms (VSCode, CLI, JetBrains).
 *
 * MULTI-INSTANCE BEHAVIOR:
 * Settings are committed through the revisioned SettingsRepository. Each instance keeps an
 * in-memory snapshot for reads, reconciles higher committed revisions through a file watcher,
 * and publishes committed changes to every registered controller in the process.
 *
 * Task-scoped state remains isolated by task ID. Global Settings are shared facts and converge
 * across running VS Code instances without allowing stale full-file writes to overwrite newer
 * keys.
 */
export class StateManager {
    private static instance: StateManager | null = null
    private static initializationPromise: Promise<StateManager> | null = null

    private globalStateCache: GlobalStateAndSettings = {} as GlobalStateAndSettings
    /** Settings cache — non-deprecated SETTINGS_FIELDS, persisted to settings/settings.json */
    private settingsCache: Settings = {} as Settings
    /** Derived only from adopted repository snapshots, never from optimistic or scoped overlays. */
    private committedUiLanguagePreference: UiLanguagePreference = DEFAULT_UI_LANGUAGE_PREFERENCE
    /** Legacy/global defaults used only while the first canonical Settings snapshot is applied. */
    private settingsFallbackCache: Partial<Settings> = {}
    private settingsFallbackActive = true
    /** Per-task settings cache keyed by taskId. null/undefined keys use empty fallback. */
    private taskStateCache = new Map<string, Partial<Settings>>()
    private sessionOverrideCache: Partial<Settings> = {}
    /** The taskId that loaded its settings most recently. Used for reading per-task cache. */
    private activeTaskId?: string
    private remoteConfigCache: Partial<RemoteConfigFields> = {} as RemoteConfigFields
    private secretsCache: Secrets = {} as Secrets
    private workspaceStateCache: LocalState = {} as LocalState

    /**
     * File-backed storage context. All reads/writes to persistent state go through here.
     * Do NOT access VSCode's ExtensionContext for storage — use this instead.
     */
    private storage: StorageContext
    private settingsRepository?: SettingsRepository
    private settingsRepositoryUnsubscribe?: () => void
    private appliedSettingsRevision = 0
    /**
     * Workspace-scoped preference document (workspaces/<hash>/settings.json).
     *
     * Kept separate from `workspaceState` so a workspace-level preference is
     * committed with the same strong consistency as global settings instead of the
     * delayed batch used for workspace state.
     */
    private workspaceSettingsRepository?: SettingsRepository
    private isInitialized = false

    // Debounced persistence state
    private pendingGlobalState = new Set<GlobalStateAndSettingsKey>()
    /** Pending settings keys to persist to settings.json */
    private pendingSettings = new Set<SettingsKey>()
    private pendingTaskState = new Map<string, Set<SettingsKey>>()
    private pendingSecrets = new Set<SecretKey>()
    private pendingWorkspaceState = new Set<LocalStateKey>()
    private persistenceTimeout: NodeJS.Timeout | null = null
    private persistenceQueue: Promise<void> = Promise.resolve()
    /**
     * Wall-clock cost of each store written by the most recent mutation batch.
     * The batch number lets a reader reject samples that were measured in a
     * different batch instead of combining costs never measured together.
     */
    private lastBatchStoreCosts: Partial<Record<PersistenceStore, StoreCostSample>> = {}
    /** Bumped per persistence batch so samples from different batches never mix. */
    private persistenceBatchSequence = 0
    private shuttingDown = false
    private shutdownPromise?: Promise<void>
    private readonly PERSISTENCE_DELAY_MS = 2000

    // Callbacks for persistence errors — multiple controllers may register.
    private onPersistenceErrorCallbacks = new Set<(event: PersistenceErrorEvent) => void | Promise<void>>()

    // Callbacks to sync external state changes — multiple controllers may register.
    private onSyncExternalChangeCallbacks = new Set<(event: StateSyncEvent) => void | Promise<void>>()

    /** TaskHistory instance backed by the shared SQLite UnifyStore database. */
    private _taskHistory: TaskHistory | null = null

    private constructor(storage: StorageContext) {
        this.storage = storage
    }

    /**
     * Initialize the cache by loading data from the file-backed StorageContext.
     */
    public static async initialize(storage: StorageContext): Promise<StateManager> {
        if (StateManager.instance) {
            throw new Error("StateManager has already been initialized.")
        }
        if (StateManager.initializationPromise) {
            return StateManager.initializationPromise
        }

        const initialization = StateManager.initializeCandidate(storage)
        StateManager.initializationPromise = initialization
        try {
            return await initialization
        } finally {
            if (StateManager.initializationPromise === initialization) {
                StateManager.initializationPromise = null
            }
        }
    }

    private static async initializeCandidate(storage: StorageContext): Promise<StateManager> {
        const candidate = new StateManager(storage)
        let taskHistory: TaskHistory | null = null
        try {
            await initializeDistinctId(storage)

            // Load all extension state from file-backed stores
            const globalState = await readGlobalStateFromStorage(storage.globalState)
            const secrets = readSecretsFromStorage(storage.secrets)
            const workspaceState = readWorkspaceStateFromStorage(storage.workspaceState)

            // Populate non-Settings caches without triggering persistence during initialization.
            candidate.populateCache(globalState, secrets, workspaceState)
            candidate.captureSettingsFallbackCache(globalState)

            // Load Settings from the canonical repository after global state so the
            // committed Settings snapshot remains authoritative for overlapping keys.
            await StateManager.loadAndMigrateSettings(candidate, storage, globalState)

            // Drop legacy entries only after the Settings document owns their values,
            // so a failed migration never causes data loss. A failure here is not
            // fatal: the marker stays behind and the next launch retries.
            try {
                await cleanupLegacyGlobalState(storage.globalStateBackingStore)
            } catch (error) {
                Logger.warn("[StateManager] Legacy global state cleanup deferred:", error)
            }
            await StateManager.cleanupRemovedSettingsKeys(candidate)

            // Create TaskHistory inside the injected storage boundary.
            const databasePath = storage.taskHistoryDatabasePath
            // The database is the migration marker: importing only when it is absent
            // keeps the one-time collapse from running again on every launch.
            const needsLegacyImport = !(await fileExistsAtPath(databasePath))
            taskHistory = await openTaskHistory(databasePath)
            if (needsLegacyImport) {
                await importLegacyTaskHistory(taskHistory, storage.taskHistoryPath)
            }
            await taskHistory.startWatcher(databasePath)
            const historyStore = taskHistory
            historyStore.onChange(() => candidate.refreshTaskHistoryFromDisk(historyStore))
            candidate._taskHistory = taskHistory

            // Populate initial taskHistory cache
            const initialHistory = await taskHistory.getDeduplicated()
            candidate.globalStateCache.taskHistory = initialHistory
            candidate.isInitialized = true
            StateManager.instance = candidate

            // Start agent config loading in background — does NOT block initialization
            AgentConfigLoader.getInstance()
            return candidate
        } catch (error) {
            Logger.error("[StateManager] Failed to initialize:", error)
            candidate._taskHistory = null
            await Promise.all([candidate.dispose(), taskHistory?.dispose()])
            if (StateManager.instance === candidate) StateManager.instance = null
            throw error
        }
    }

    /**
     * Drop keys that the Settings schema no longer declares. A failure is not
     * fatal: the values stay unreadable and the next launch retries.
     */
    private static async cleanupRemovedSettingsKeys(instance: StateManager): Promise<void> {
        const repository = instance.settingsRepository
        if (!repository) return
        try {
            const removed = await cleanupRemovedSettings(repository)
            if (removed.length > 0) instance.applySettingsSnapshot(repository.readSnapshot())
        } catch (error) {
            Logger.warn("[StateManager] Removed settings cleanup deferred:", error)
        }
    }

    /**
     * Load settings from settings/settings.json.
     * If settings.json doesn't exist or hasn't been migrated, extract non-deprecated
     * SettingsKeys from globalState and write to settings.json.
     */
    private static async loadAndMigrateSettings(
        instance: StateManager,
        storage: StorageContext,
        _globalState: GlobalStateAndSettings,
    ): Promise<void> {
        const repository = new SettingsRepository({ filePath: storage.settingsFilePath })
        instance.settingsRepository = repository
        instance.settingsRepositoryUnsubscribe = repository.subscribe((commit) => instance.applySettingsCommit(commit))

        await repository.initialize()
        instance.applySettingsSnapshot(repository.readSnapshot())

        // Workspace preferences live in their own document and are read on demand,
        // so they are never merged into the global settings cache.
        const workspaceRepository = new SettingsRepository({ filePath: storage.workspaceSettingsFilePath })
        instance.workspaceSettingsRepository = workspaceRepository
        await workspaceRepository.initialize()

        const existingValues = repository.readSnapshot().values as Record<string, unknown>
        const existingSentinel = existingValues[SETTINGS_MIGRATION_VERSION_KEY]
        if (typeof existingSentinel === "number" && existingSentinel >= SETTINGS_MIGRATION_VERSION) {
            instance.disableSettingsFallback()
            return
        }

        // Deprecated Settings remain in legacy global state and are not copied into
        // the canonical Settings document during the one-time migration.
        const deprecatedSettings = new Set(["liteLlmBaseUrl", "requestyBaseUrl", "ocaMode"])
        const settingsEntries: Record<string, unknown> = {}
        for (const key of SettingsKeys) {
            const keyName = key as string
            if (deprecatedSettings.has(keyName) || existingValues[keyName] !== undefined) continue
            const legacyValue = storage.globalState.get(keyName)
            if (legacyValue !== undefined) {
                settingsEntries[keyName] = legacyValue
            }
        }
        settingsEntries[SETTINGS_MIGRATION_VERSION_KEY] = SETTINGS_MIGRATION_VERSION

        await repository.mutate(settingsEntries as Partial<Settings>)
        instance.applySettingsSnapshot(repository.readSnapshot())
        instance.disableSettingsFallback()
    }

    /**
     * Snapshot legacy Settings values before the canonical repository loads.
     *
     * Installations that predate the Settings document keep their values in the
     * legacy global state file. The snapshot is taken from that legacy source
     * directly, so the fallback stays available even though Settings are no
     * longer projected into the global state cache.
     */
    private captureSettingsFallbackCache(legacyGlobalState: GlobalStateAndSettings): void {
        const fallback = this.settingsFallbackCache as Record<string, unknown>
        const legacy = legacyGlobalState as unknown as Record<string, unknown>
        for (const key of SettingsKeys) {
            const value = legacy[key as string]
            if (value !== undefined) {
                fallback[key as string] = value
            }
        }
    }

    private async applySettingsCommit(commit: SettingsCommit): Promise<void> {
        if (commit.revision <= this.appliedSettingsRevision) {
            return
        }
        this.applySettingsSnapshot(commit.snapshot)
        await this.notifySyncExternalChange({ source: "settings", commit })
    }

    /**
     * Adopt a committed Settings snapshot into the in-memory Settings cache.
     *
     * Settings are never copied into the global state cache. The Settings
     * document is their only persistence target, so projecting them would make
     * globalState.json accumulate a second, always-stale copy of every setting.
     * Readers resolve a missing key through the legacy fallback and then the
     * declared default instead.
     */
    private applySettingsSnapshot(snapshot: SettingsSnapshot): void {
        const pendingValues = new Map<string, unknown>()
        for (const key of this.pendingSettings) {
            pendingValues.set(key as string, (this.settingsCache as Record<string, unknown>)[key as string])
        }

        this.settingsCache = { ...(snapshot.values as Settings) }
        this.committedUiLanguagePreference = normalizeUiLanguagePreference(snapshot.values.uiLanguage)
        this.appliedSettingsRevision = snapshot.revision
        const settingsRecord = this.settingsCache as Record<string, unknown>

        // Drop any Settings key that an older build projected into global state so
        // the cleanup does not depend on the on-disk migration alone.
        const globalRecord = this.globalStateCache as Record<string, unknown>
        for (const key of SettingsKeys) {
            delete globalRecord[key as string]
        }

        // Preserve optimistic local mutations until their own transaction commits.
        for (const [key, value] of pendingValues) {
            if (value === undefined) {
                delete settingsRecord[key]
            } else {
                settingsRecord[key] = value
            }
        }
    }

    /**
     * Resolve a Settings key that the canonical document does not define.
     *
     * Pre-migration installations still hold their values in the legacy global
     * state snapshot; everything else falls back to the declared default.
     */
    private resolveSettingsFallback<K extends SettingsKey>(key: K): Settings[K] {
        if (this.settingsFallbackActive) {
            const fallbackValue = (this.settingsFallbackCache as Record<string, unknown>)[key as string]
            if (fallbackValue !== undefined) {
                return fallbackValue as Settings[K]
            }
        }
        return getDefaultValue(key) as Settings[K]
    }

    private disableSettingsFallback(): void {
        this.settingsFallbackActive = false
        this.settingsFallbackCache = {}
    }

    /**
     * Pull the task history back in after the database changed on disk.
     *
     * The watcher fires for this process's own commits as much as for another
     * window's, and the signal carries no payload, so the history has to be
     * read back to find out whether anything actually changed. Broadcasting
     * without that read republished the cache that was already current, which
     * is what made an idle task publish state continuously.
     *
     * The read includes writes still settling in this process. Reading disk
     * alone would roll the cache back to the state before a queued write,
     * because a metadata update returns its staged row to the caller before
     * the transaction commits.
     */
    private async refreshTaskHistoryFromDisk(historyStore: TaskHistory, attempt = 0): Promise<void> {
        if (this.onSyncExternalChangeCallbacks.size === 0) return
        let history: HistoryItem[]
        try {
            history = await historyStore.getDeduplicatedWithPendingWrites()
        } catch (error) {
            // Dropping the refresh here would strand a cross-window update
            // until an unrelated change happened to arrive, so retry within a
            // bound instead of returning silently.
            if (attempt + 1 >= TASK_HISTORY_REFRESH_MAX_ATTEMPTS) {
                Logger.error("[StateManager] Gave up refreshing task history after a disk change:", error)
                return
            }
            Logger.warn(
                `[StateManager] Retrying task history refresh (attempt ${attempt + 1}/${TASK_HISTORY_REFRESH_MAX_ATTEMPTS}):`,
                error,
            )
            const timer = setTimeout(
                () => {
                    void this.refreshTaskHistoryFromDisk(historyStore, attempt + 1)
                },
                TASK_HISTORY_REFRESH_RETRY_MS * (attempt + 1),
            )
            timer.unref?.()
            return
        }
        const previous = this.globalStateCache.taskHistory
        if (previous && deepEqual(previous, history)) return
        this.globalStateCache.taskHistory = history
        await this.notifySyncExternalChange({ source: "task_history" })
    }

    private async notifySyncExternalChange(event: StateSyncEvent): Promise<void> {
        const startedAt = performance.now()
        const callbacks = new Set(this.onSyncExternalChangeCallbacks)
        let index = 0
        for (const callback of callbacks) {
            const callbackStartedAt = performance.now()
            try {
                await callback(event)
            } catch (error) {
                Logger.error("[StateManager] Failed to broadcast committed Settings state:", error)
            } finally {
                recordPerfPhase(PerfDomain.Settings, "sync_callback", performance.now() - callbackStartedAt, {
                    index,
                    source: event.source,
                    callbacks: callbacks.size,
                })
                if (Logger.isDebugEnabled()) {
                    Logger.debug(
                        `[SettingsPerf] phase=sync_callback index=${index} source=${event.source} durationMs=${Math.round(performance.now() - callbackStartedAt)} callbacks=${callbacks.size}`,
                    )
                }
                index++
            }
        }
        recordPerfPhase(PerfDomain.Settings, "sync_broadcast", performance.now() - startedAt, {
            source: event.source,
            callbacks: callbacks.size,
        })
        if (Logger.isDebugEnabled()) {
            Logger.debug(
                `[SettingsPerf] phase=sync_broadcast source=${event.source} callbacks=${callbacks.size} totalMs=${Math.round(performance.now() - startedAt)}`,
            )
        }
    }

    public static get(): StateManager {
        if (!StateManager.instance) {
            throw new Error("StateManager has not been initialized")
        }
        return StateManager.instance
    }

    /** Reset the singleton for testing after all owned watcher resources have closed. */
    public static async resetForTest(): Promise<void> {
        const instance = StateManager.instance
        StateManager.instance = null
        if (!instance) {
            return
        }

        const taskHistory = instance._taskHistory
        instance._taskHistory = null
        await Promise.all([instance.dispose(), taskHistory?.dispose(), AgentConfigLoader.resetInstanceForTests()])
    }

    /**
     * Flush and dispose the singleton after all consumers have stopped using it.
     * The singleton remains visible until disposal completes so late cleanup can
     * still unregister callbacks against the same StateManager instance.
     */
    public static async shutdown(): Promise<void> {
        const instance = StateManager.instance
        if (!instance) return
        if (!instance.shutdownPromise) {
            instance.shutdownPromise = instance.shutdownInstance()
        }

        try {
            await instance.shutdownPromise
            StateManager.instance = null
        } catch (error) {
            instance.shutdownPromise = undefined
            throw error
        }
    }

    private async shutdownInstance(): Promise<void> {
        this.shuttingDown = true
        try {
            await this.flushPendingState()
            const taskHistory = this._taskHistory
            this._taskHistory = null
            await Promise.all([this.dispose(), taskHistory?.dispose()])
        } catch (error) {
            this.shuttingDown = false
            throw error
        }
    }

    /**
     * Register callbacks for state manager events.
     * Multiple callers can register simultaneously — callbacks are appended
     * to a Set so the last-registered controller does not shadow earlier ones.
     *
     * Returns a disposal function that removes the registered callbacks.
     * Callers should invoke the disposal function when their lifecycle ends
     * (e.g. Controller.dispose()) so closed windows don't keep receiving
     * state-change notifications.
     */
    public registerCallbacks(callbacks: {
        onPersistenceError?: (event: PersistenceErrorEvent) => void | Promise<void>
        onSyncExternalChange?: (event: StateSyncEvent) => void | Promise<void>
    }): () => void {
        const { onPersistenceError, onSyncExternalChange } = callbacks

        if (onPersistenceError) {
            this.onPersistenceErrorCallbacks.add(onPersistenceError)
        }
        if (onSyncExternalChange) {
            this.onSyncExternalChangeCallbacks.add(onSyncExternalChange)
        }

        // Return a disposal function so the caller can unregister itself
        return () => {
            if (onPersistenceError) {
                this.onPersistenceErrorCallbacks.delete(onPersistenceError)
            }
            if (onSyncExternalChange) {
                this.onSyncExternalChangeCallbacks.delete(onSyncExternalChange)
            }
        }
    }

    /**
     * Set one global state or Settings key and schedule its debounced write.
     *
     * A Settings key is routed to the Settings document only. Writing it to the
     * global state cache as well would persist a duplicate that later diverges
     * from the canonical value.
     */
    setGlobalState<K extends keyof GlobalStateAndSettings>(key: K, value: GlobalStateAndSettings[K] | undefined): void {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        this.ensureMutationAllowed()
        if (isAwayPreference(key as string)) throw new Error("Away preferences require an awaited canonical transaction")

        if (isSettingsKey(key as string)) {
            ;(this.settingsCache as Record<string, unknown>)[key as string] = value
            this.pendingSettings.add(key as unknown as SettingsKey)
            this.scheduleDebouncedPersistence()
            return
        }
        // Update cache immediately for instant access. The public setter permits
        // undefined as an explicit delete value even for fields with a default.
        ;(this.globalStateCache as Record<string, unknown>)[key as string] = value
        this.pendingGlobalState.add(key)

        this.scheduleDebouncedPersistence()
    }

    /**
     * Set several global state or Settings keys in one debounced write.
     *
     * Each key is routed to exactly one store, matching setGlobalState().
     */
    setGlobalStateBatch(updates: Partial<GlobalStateAndSettings>): void {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        this.ensureMutationAllowed()

        if (Object.keys(updates).some(isAwayPreference))
            throw new Error("Away preferences require an awaited canonical transaction")
        const updateRecord = updates as Record<string, unknown>
        const settingsRecord = this.settingsCache as Record<string, unknown>
        const globalRecord = this.globalStateCache as Record<string, unknown>

        for (const key of Object.keys(updates)) {
            if (isSettingsKey(key)) {
                settingsRecord[key] = updateRecord[key]
                this.pendingSettings.add(key as SettingsKey)
                continue
            }
            globalRecord[key] = updateRecord[key]
            this.pendingGlobalState.add(key as GlobalStateAndSettingsKey)
        }

        // Schedule debounced persistence
        this.scheduleDebouncedPersistence()
    }

    private setRemoteConfigState(updates: Partial<GlobalStateAndSettings>): void {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }

        // Update cache in one go
        this.remoteConfigCache = {
            ...this.remoteConfigCache,
            ...filterAllowedRemoteConfigFields(updates),
        }
    }

    /**
     * Get or create a per-task cache entry. Returns the cache for the given task.
     */
    private getOrCreateTaskCache(taskId: string): Partial<Settings> {
        let cache = this.taskStateCache.get(taskId)
        if (!cache) {
            cache = {}
            this.taskStateCache.set(taskId, cache)
        }
        return cache
    }

    /**
     * Expose the raw cache entry for a task so that TaskStateManager
     * can hold a direct reference.  Mutations to the returned object
     * are immediately visible to this StateManager — no activeTaskId
     * routing required.
     *
     * @param taskId The task to get a cache reference for
     * @returns The mutable cache entry (created if missing)
     */
    getTaskCacheRef(taskId: string): Partial<Settings> {
        return this.getOrCreateTaskCache(taskId)
    }

    /**
     * Mark a task-scoped setting as dirty so it will be persisted
     * on the next debounced write.  Used by TaskStateManager when
     * it writes a setting via its direct cache reference.
     *
     * @param taskId The task whose setting changed
     * @param key The setting key that was modified
     */
    markTaskSettingDirty(taskId: string, key: SettingsKey): void {
        this.ensureMutationAllowed()
        if (!this.pendingTaskState.has(taskId)) {
            this.pendingTaskState.set(taskId, new Set())
        }
        this.pendingTaskState.get(taskId)?.add(key)
        this.scheduleDebouncedPersistence()
    }

    /**
     * Switch the active task context for per-task settings reads.
     *
     * Called by Controller.initTask() and OrchestratorController when switching between tasks.
     */
    setActiveTask(taskId: string): void {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        this.activeTaskId = taskId
        // Ensure the cache entry exists
        this.getOrCreateTaskCache(taskId)
    }

    /**
     * Set method for task settings keys - updates cache immediately and schedules debounced persistence
     */
    setTaskSettings<K extends keyof Settings>(taskId: string, key: K, value: Settings[K]): void {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        this.ensureMutationAllowed()

        // Update per-task cache immediately for instant access
        const cache = this.getOrCreateTaskCache(taskId)
        cache[key] = value

        // Add to pending persistence set and schedule debounced write
        if (!this.pendingTaskState.has(taskId)) {
            this.pendingTaskState.set(taskId, new Set())
        }
        this.pendingTaskState.get(taskId)?.add(key)
        this.scheduleDebouncedPersistence()
    }

    /**
     * Clear one task-scoped setting so reads fall back to global settings.
     */
    clearTaskSetting<K extends keyof Settings>(taskId: string, key: K): void {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        this.ensureMutationAllowed()

        const cache = this.getOrCreateTaskCache(taskId)
        delete cache[key]

        if (!this.pendingTaskState.has(taskId)) {
            this.pendingTaskState.set(taskId, new Set())
        }
        this.pendingTaskState.get(taskId)?.add(key)
        this.scheduleDebouncedPersistence()
    }

    /**
     * Batch set method for task settings keys - updates cache immediately and schedules debounced persistence
     */
    setTaskSettingsBatch(taskId: string, updates: Partial<Settings>): void {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        this.ensureMutationAllowed()

        // Update per-task cache in one go
        const cache = this.getOrCreateTaskCache(taskId)
        Object.assign(cache, updates)

        // Then track the keys for persistence
        if (!this.pendingTaskState.has(taskId)) {
            this.pendingTaskState.set(taskId, new Set())
        }
        Object.keys(updates).forEach((key) => {
            this.pendingTaskState.get(taskId)?.add(key as SettingsKey)
        })

        // Schedule debounced persistence
        this.scheduleDebouncedPersistence()
    }

    /**
     * Set the active task ID for per-task settings isolation.
     * Called by Controller before reading task-level settings via getGlobalSettingsKey.
     */
    setActiveTaskId(taskId: string | undefined): void {
        this.activeTaskId = taskId
    }

    /**
     * Load task settings from disk into cache
     */
    async loadTaskSettings(taskId: string): Promise<void> {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }

        // Set this task as the active one so getGlobalSettingsKey reads the correct cache
        this.activeTaskId = taskId

        try {
            const taskSettings = (await readTaskSettingsFromStorage(taskId)) as Record<string, unknown>
            const removedKeys = findRemovedSettingsKeys(taskSettings)
            for (const key of removedKeys) delete taskSettings[key]
            // Populate per-task cache with loaded settings
            const cache = this.getOrCreateTaskCache(taskId)
            Object.assign(cache, taskSettings)
            if (removedKeys.length > 0) this.scheduleRemovedTaskSettingsCleanup(taskId, removedKeys)
        } catch (error) {
            // If reading fails, just use empty cache for this task
            Logger.error("[StateManager] Failed to load task settings, defaulting to globally selected settings.", error)
        }
    }

    /**
     * Delete removed keys from a task settings document through the same
     * debounced writer as every other task setting, so the cleanup never races
     * a concurrent task-settings write. The cache never holds these keys, so the
     * writer persists them as deletions.
     */
    private scheduleRemovedTaskSettingsCleanup(taskId: string, keys: readonly string[]): void {
        if (this.shuttingDown) return
        let pending = this.pendingTaskState.get(taskId)
        if (!pending) {
            pending = new Set()
            this.pendingTaskState.set(taskId, pending)
        }
        for (const key of keys) pending.add(key as SettingsKey)
        this.scheduleDebouncedPersistence()
    }

    /**
     * Clear task settings cache - ensures pending changes are persisted first
     */
    async clearTaskSettings(taskId?: string): Promise<void> {
        // If there are pending task settings, persist them first
        if (this.pendingTaskState.size > 0) {
            try {
                // Persist pending task state immediately
                await this.persistTaskStateBatch(this.pendingTaskState)
                // Clear pending set after successful persistence
                this.pendingTaskState.clear()
            } catch (error) {
                Logger.error("[StateManager] Failed to persist task settings before clearing:", error)
            }
        }

        // Clear the explicitly requested task. Legacy callers without an ID still
        // target activeTaskId, but multi-controller callers must not depend on it.
        const targetTaskId = taskId ?? this.activeTaskId
        if (targetTaskId) {
            this.taskStateCache.delete(targetTaskId)
            if (this.activeTaskId === targetTaskId) {
                this.activeTaskId = undefined
            }
        }
        this.pendingTaskState.clear()
    }

    /**
     * Set method for secret keys - updates cache immediately and schedules debounced persistence
     */
    setSecret<K extends keyof Secrets>(key: K, value: Secrets[K]): void {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        this.ensureMutationAllowed()

        // Route to split stores for migrated keys
        switch (key) {
            case "clineApiKey":
                setAccountApiKey(value as string)
                return
            case "clineAccountId":
                setAccountId(value as string)
                return
            case "cline:clineAccountId":
                setFirebaseAccountId(value as string)
                return
            case "wandbApiKey":
                setWandbApiKey(value as string)
                return
            default: {
                // Update legacy cache for non-migrated keys
                this.secretsCache[key] = value
                this.pendingSecrets.add(key)
                this.scheduleDebouncedPersistence()
            }
        }
    }

    /**
     * Batch set method for secret keys - updates cache immediately and schedules debounced persistence
     */
    setSecretsBatch(updates: Partial<Secrets>): void {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        this.ensureMutationAllowed()

        // Update cache immediately for all keys
        Object.entries(updates).forEach(([key, value]) => {
            // Skip unchanged values as we don't want to trigger unnecessary
            // writes & incorrectly fire an onDidChange events.
            const current = this.secretsCache[key as keyof Secrets]
            if (current === value) {
                return
            }
            this.secretsCache[key as keyof Secrets] = value
            this.pendingSecrets.add(key as SecretKey)
        })

        // Schedule debounced persistence
        this.scheduleDebouncedPersistence()
    }

    /**
     * Set method for workspace state keys - updates cache immediately and schedules debounced persistence
     */
    setWorkspaceState<K extends keyof LocalState>(key: K, value: LocalState[K]): void {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        this.ensureMutationAllowed()

        // Update cache immediately for instant access
        this.workspaceStateCache[key] = value

        // Add to pending persistence set and schedule debounced write
        this.pendingWorkspaceState.add(key)
        this.scheduleDebouncedPersistence()
    }

    /**
     * Batch set method for workspace state keys - updates cache immediately and schedules debounced persistence
     */
    setWorkspaceStateBatch(updates: Partial<LocalState>): void {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        this.ensureMutationAllowed()

        // Update cache immediately for all keys
        Object.entries(updates).forEach(([key, value]) => {
            this.workspaceStateCache[key as keyof LocalState] = value
            this.pendingWorkspaceState.add(key as LocalStateKey)
        })

        // Schedule debounced persistence
        this.scheduleDebouncedPersistence()
    }

    /**
     * Set a session-scoped override for a settings key.
     * Session overrides are in-memory only and are NEVER persisted to disk.
     * They take precedence after remote config but before task-specific and global settings.
     *
     * Use this for CLI flags like --yolo that should apply for the current
     * process lifetime only, without modifying the user's saved settings.
     */
    setSessionOverride<K extends keyof Settings>(key: K, value: Settings[K]): void {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        this.sessionOverrideCache[key] = value
    }

    /**
     * Set method for remote config field - updates cache immediately (no persistence)
     * Remote config is read-only from the extension's perspective and only stored in memory
     */
    setRemoteConfigField<K extends keyof RemoteConfigFields>(key: K, value: RemoteConfigFields[K]): void {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }

        // Update cache immediately for instant access (no persistence needed)
        this.remoteConfigCache[key] = value
    }

    /**
     * Get method for remote config settings - returns cache immediately (no persistence)
     * Remote config is read-only from the extension's perspective and only stored in memory
     */
    getRemoteConfigSettings(): Partial<RemoteConfigFields> {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }

        return this.remoteConfigCache
    }

    /**
     * Clear remote config cache
     * Used when switching organizations or when remote config is no longer applicable
     */
    clearRemoteConfig(): void {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }

        this.remoteConfigCache = {} as GlobalStateAndSettings
    }

    /**
     * Atomically replace the entire remote config cache.
     * Use this instead of clearRemoteConfig() + setRemoteConfigField() loops
     * to avoid a window where the cache is empty and concurrent readers get stale data.
     */
    replaceRemoteConfig(newCache: Partial<RemoteConfigFields>): void {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }

        this.remoteConfigCache = { ...newCache }
    }

    /**
     * Global scope only: away preferences, the global Settings document, then the
     * declared default. Never consults remote configuration, session overrides, a
     * Task, or the workspace document.
     */
    getGlobalApiConfiguration(): ApiConfiguration {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        return this.constructApiConfiguration(["global"], undefined)
    }

    /**
     * Workspace scope: the global scope overlaid by the bound workspace Settings
     * document. Without a bound document both scopes read the same values, so this
     * equals getGlobalApiConfiguration(). That equality is an invariant of having
     * one document, not a fallback to another scope.
     */
    getWorkspaceApiConfiguration(): ApiConfiguration {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        return this.constructApiConfiguration(["workspace", "global"], undefined)
    }

    /**
     * The one effective resolution: remote → session → task → workspace → global.
     *
     * Every field records the layer that answered it, so an inherited Profile is
     * never indistinguishable from one the Task chose itself.
     */
    resolveApiConfiguration(taskId: string): ResolvedApiConfiguration {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        const layers = ["remote", "session", "task", "workspace", "global"] as const
        const sources: Partial<Record<keyof ApiConfiguration, ApiConfigurationScope>> = {}
        const configuration = this.constructApiConfiguration(layers, taskId, sources)
        const mode = this.readScopedSetting("mode", layers, taskId).value === "plan" ? "plan" : "act"
        return { configuration, sources, usedFallback: !this.taskBoundProfile(taskId, mode) }
    }

    /** Resolve a settings value for one explicit task without changing activeTaskId. */
    getSettingsKeyForTask<K extends keyof Settings>(key: K, taskId?: string): Settings[K] {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        return this.getSettingWithOverrideForTask(key, taskId)
    }

    /**
     * Read a Settings key for the workspace surface.
     *
     * Precedence: away preferences, remote configuration, session override,
     * the bound workspace document, the global Settings document, then the
     * declared default. A Task is not consulted; the start screen and other
     * workspace-scoped readers need the workspace's own value.
     */
    getWorkspaceSettingsKey<K extends keyof Settings>(key: K): Settings[K] {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        if (isAwayPreference(key)) return this.getCanonicalSettingsKey(key)
        if (this.remoteConfigCache[key] !== undefined) {
            return this.remoteConfigCache[key] as Settings[K]
        }
        if (this.sessionOverrideCache[key] !== undefined) {
            return this.sessionOverrideCache[key] as Settings[K]
        }
        const workspaceValue = this.workspaceSettingsRepository?.readSnapshot().values[key]
        if (workspaceValue !== undefined) return workspaceValue
        if (this.settingsCache[key] !== undefined) return this.settingsCache[key]
        return this.resolveSettingsFallback(key)
    }

    /**
     * Convenience method for setting API configuration
     * Automatically categorizes keys based on STATE_DEFINITION and SecretKeys
     */
    setApiConfiguration(apiConfiguration: ApiConfiguration): void {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }

        // Automatically categorize the API configuration keys
        const { settingsUpdates, secretsUpdates } = Object.entries(apiConfiguration).reduce(
            (acc, [key, value]) => {
                if (key === undefined || value === undefined) {
                    return acc // Skip undefined values
                }

                if (isSecretKey(key)) {
                    // This is a secret key
                    acc.secretsUpdates[key as keyof Secrets] = value as any
                } else if (isSettingsKey(key)) {
                    // This is a settings key
                    acc.settingsUpdates[key as keyof Settings] = value as any
                }

                return acc
            },
            { settingsUpdates: {} as Partial<Settings>, secretsUpdates: {} as Partial<Secrets> },
        )

        // Batch update settings (stored in global state)
        if (Object.keys(settingsUpdates).length > 0) {
            this.setRemoteConfigState(settingsUpdates)
            this.setGlobalStateBatch(settingsUpdates)
        }

        // Batch update secrets
        if (Object.keys(secretsUpdates).length > 0) {
            this.setSecretsBatch(secretsUpdates)
        }
    }

    /**
     * Read a global settings key.
     *
     * Precedence: away preference > remote config > session override > global
     * document > legacy fallback > declared default. A Task is not consulted; use
     * an explicit-task entry point when a Task's own choice must apply.
     */
    getCanonicalSettingsKey<K extends keyof Settings>(key: K): Settings[K] {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        if (isAwayPreference(key)) return (this.readAwaySettingsSnapshot().values[key] ?? false) as Settings[K]
        if (this.remoteConfigCache[key] !== undefined) {
            return this.remoteConfigCache[key] as Settings[K]
        }
        if (this.sessionOverrideCache[key] !== undefined) {
            return this.sessionOverrideCache[key] as Settings[K]
        }
        if (this.settingsCache[key] !== undefined) {
            return this.settingsCache[key]
        }
        return this.resolveSettingsFallback(key)
    }

    getGlobalSettingsKey<K extends keyof Settings>(key: K): Settings[K] {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        if (isAwayPreference(key)) return this.getCanonicalSettingsKey(key)
        if (this.remoteConfigCache[key] !== undefined) {
            return this.remoteConfigCache[key] as Settings[K]
        }
        if (this.sessionOverrideCache[key] !== undefined) {
            return this.sessionOverrideCache[key] as Settings[K]
        }
        // Auto-Approve is a live global permission. A historical Task snapshot must
        // never shadow changes made from this or another running VS Code instance.
        if (key === "autoApprovalSettings") {
            return this.getCanonicalSettingsKey(key)
        }
        // Look up the active task's cache to support per-task settings isolation
        if (this.activeTaskId) {
            const taskCache = this.taskStateCache.get(this.activeTaskId)
            if (taskCache && taskCache[key] !== undefined) {
                return taskCache[key]
            }
        }
        // The Settings document is authoritative; a key it does not define resolves
        // through the legacy fallback and then its declared default.
        if (this.settingsCache[key] !== undefined) {
            return this.settingsCache[key]
        }
        return this.resolveSettingsFallback(key)
    }

    /** Last committed UI preference; safe to project even while the repository is temporarily unavailable. */
    getUiLanguagePreference(): UiLanguagePreference {
        if (!this.isInitialized) throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        return this.committedUiLanguagePreference
    }

    /** Notify active quota waits when an explicit disable is committed, including external writes. */
    onUsageRetryDisabled(stop: () => void): () => void {
        const repository = this.settingsRepository
        if (!repository) throw new Error("Settings repository is not initialized")
        return repository.subscribe(({ changedKeys, snapshot }) => {
            if (changedKeys.includes("autoRetryUsageLimit") && snapshot.values.autoRetryUsageLimit === false) stop()
        })
    }

    /** Canonical committed values only: no task, remote-config, session, or optimistic overlays. */
    readAwaySettingsSnapshot(): SettingsSnapshot {
        const repository = this.settingsRepository
        if (!repository) throw new Error("Settings repository is not initialized")
        return repository.readSnapshot()
    }

    subscribeAwaySettings(listener: (snapshot: SettingsSnapshot) => void, unavailable: () => void): () => void {
        const repository = this.settingsRepository
        if (!repository) throw new Error("Settings repository is not initialized")
        const unsubscribe = repository.subscribe((commit) => listener(commit.snapshot))
        const unsubscribeUnavailable = repository.subscribeUnavailable(unavailable)
        return () => {
            unsubscribe()
            unsubscribeUnavailable()
        }
    }

    async mutateAwayPreferences(patch: AwayPreferencePatch): Promise<SettingsSnapshot> {
        this.ensureMutationAllowed()
        if (Object.keys(patch).some((key) => !isAwayPreference(key))) throw new Error("Invalid Away preference key")
        const repository = this.settingsRepository
        if (!repository) throw new Error("Settings repository is not initialized")
        return (await repository.mutate(patch)).snapshot
    }

    async revokeAwayMode(): Promise<SettingsSnapshot> {
        this.ensureMutationAllowed()
        const repository = this.settingsRepository
        if (!repository) throw new Error("Settings repository is not initialized")
        return (await repository.revokeAwayMode()).snapshot
    }

    /** Atomically mutate one global Setting against the latest cross-process committed snapshot. */
    async mutateGlobalSettingsKey<K extends SettingsKey>(
        key: K,
        resolveValue: (currentValue: Settings[K]) => Settings[K] | undefined,
    ): Promise<Settings[K]> {
        this.ensureMutationAllowed()
        await this.flushPendingState()
        const repository = this.settingsRepository
        if (!repository) throw new Error("Settings repository is not initialized")

        const commit = await repository.mutateResolved((values) => {
            const currentValue = (values[key] ?? getDefaultValue(key)) as Settings[K]
            return { [key]: resolveValue(currentValue) } as Partial<Settings>
        })
        this.applySettingsSnapshot(commit.snapshot)
        return this.getCanonicalSettingsKey(key)
    }

    /**
     * True when a workspace settings document is bound to this session.
     *
     * Callers use this to pick the scope that owns a new preference; without a
     * workspace only the global scope can accept one.
     */
    get hasWorkspaceScope(): boolean {
        return this.workspaceSettingsRepository !== undefined
    }

    /**
     * Read one capability toggle map from an explicit preference scope.
     *
     * Returns a sparse override map, not an effective state: callers resolve the
     * effective value through `resolveToggles` so an absent path keeps inheriting
     * from the scope above.
     */
    getScopedCapabilityToggles<K extends SettingsKey>(scope: CapabilityScope, key: K): Settings[K] {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        if (scope === "workspace") {
            const values = this.workspaceSettingsRepository?.readSnapshot().values
            return (values?.[key] ?? getDefaultValue(key)) as Settings[K]
        }
        // Each scope must read its own store. Routing both through
        // `getGlobalSettingsKey` would collapse them, because that reader already
        // prefers the bound task document: the task layer would leak into the
        // global layer and, with no task bound, the task layer would report the
        // global value. The scope chain then has nothing left to resolve.
        if (scope === "task") {
            const taskCache = this.activeTaskId ? this.taskStateCache.get(this.activeTaskId) : undefined
            return (taskCache?.[key] ?? getDefaultValue(key)) as Settings[K]
        }
        return this.getCanonicalSettingsKey(key)
    }

    /**
     * Atomically mutate one capability toggle map in an explicit preference scope.
     *
     * Only explicit user toggles reach this path; discovery stays read-only.
     */
    async mutateScopedCapabilityToggles<K extends SettingsKey>(
        scope: CapabilityScope,
        key: K,
        resolveValue: (currentValue: Settings[K]) => Settings[K],
    ): Promise<Settings[K]> {
        // A task-scoped preference belongs to the task document. Writing it to the
        // global Settings would make one task's choice the default everywhere.
        if (scope === "task") {
            const taskId = this.activeTaskId
            if (!taskId) throw new Error("Cannot write a task-scoped capability toggle without an active task")

            this.ensureMutationAllowed()
            const currentValue = this.getScopedCapabilityToggles("task", key)
            const nextValue = resolveValue(currentValue)
            this.setTaskSettings(taskId, key, nextValue)
            return nextValue
        }
        if (scope !== "workspace") {
            return this.mutateGlobalSettingsKey(key, resolveValue)
        }

        this.ensureMutationAllowed()
        const repository = this.workspaceSettingsRepository
        if (!repository) throw new Error("Workspace settings repository is not initialized")

        const commit = await repository.mutateResolved((values) => {
            const currentValue = (values[key] ?? getDefaultValue(key)) as Settings[K]
            return { [key]: resolveValue(currentValue) } as Partial<Settings>
        })
        return (commit.snapshot.values[key] ?? getDefaultValue(key)) as Settings[K]
    }

    /**
     * Atomically mutate keys of the bound workspace Settings document.
     *
     * A workspace preference (for example the Profile a workspace opens with)
     * belongs to that workspace's document. Writing it to global Settings would
     * make one workspace's choice the default everywhere else.
     */
    async mutateWorkspaceSettings(resolvePatch: (values: Readonly<Settings>) => Partial<Settings>): Promise<SettingsSnapshot> {
        this.ensureMutationAllowed()
        const repository = this.workspaceSettingsRepository
        if (!repository) throw new Error("Workspace settings repository is not initialized")
        const commit = await repository.mutateResolved(resolvePatch)
        return commit.snapshot
    }

    /**
     * Commit workspace-surface defaults to the bound workspace document.
     *
     * Without a workspace document the same values belong to the global Settings
     * document. Start-surface Profile defaults, mode and the model split use this
     * boundary so one workspace's choice cannot change another workspace's default.
     */
    async mutateWorkspaceDefaults(resolvePatch: (values: Readonly<Settings>) => Partial<Settings>): Promise<void> {
        this.ensureMutationAllowed()
        if (this.workspaceSettingsRepository) {
            await this.mutateWorkspaceSettings(resolvePatch)
            return
        }
        this.setGlobalStateBatch(resolvePatch(this.settingsCache))
        await this.flushPendingState()
    }

    /** Atomically merge Auto-Approve changes against the latest cross-process Settings snapshot. */
    async updateAutoApprovalSettings(patch: {
        version?: number
        actions?: Partial<AutoApprovalSettings["actions"]>
        enableNotifications?: boolean
    }): Promise<AutoApprovalSettings> {
        this.ensureMutationAllowed()
        await this.flushPendingState()
        const repository = this.settingsRepository
        if (!repository) throw new Error("Settings repository is not initialized")

        const commit = await repository.mutateResolved((values) => {
            const current = values.autoApprovalSettings ?? DEFAULT_AUTO_APPROVAL_SETTINGS
            const currentVersion = current.version ?? DEFAULT_AUTO_APPROVAL_SETTINGS.version
            const version = Math.max(currentVersion + 1, patch.version ?? 0)
            return {
                autoApprovalSettings: {
                    ...current,
                    version,
                    ...(patch.enableNotifications === undefined ? {} : { enableNotifications: patch.enableNotifications }),
                    actions: { ...current.actions, ...patch.actions },
                },
            }
        })
        const committed = commit.snapshot.values.autoApprovalSettings
        if (!committed) throw new Error("Auto-Approve Settings transaction completed without a value")
        return committed
    }

    /**
     * Get method for global state keys - reads from in-memory cache
     */
    getGlobalStateKey<K extends keyof GlobalState>(key: K): GlobalState[K] {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        if (this.remoteConfigCache[key] !== undefined) {
            return this.remoteConfigCache[key] as GlobalState[K]
        }
        return this.globalStateCache[key]
    }

    /**
     * Get method for secret keys - routes to split stores for migrated keys,
     * reads from legacy secretsCache for non-migrated keys.
     */
    getSecretKey<K extends keyof Secrets>(key: K): Secrets[K] {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        // Route to split stores for migrated keys
        switch (key) {
            case "clineApiKey":
                return getAccountApiKey() as Secrets[K]
            case "clineAccountId":
                return getAccountId() as Secrets[K]
            case "cline:clineAccountId":
                return getFirebaseAccountId() as Secrets[K]
            case "wandbApiKey":
                return getWandbApiKey() as Secrets[K]
            default:
                return this.secretsCache[key]
        }
    }

    /**
     * Get method for workspace state keys - reads from in-memory cache
     */
    getWorkspaceStateKey<K extends keyof LocalState>(key: K): LocalState[K] {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        return this.workspaceStateCache[key]
    }

    /**
     * Reinitialize the state manager by clearing all state and reloading from disk
     * Used for error recovery when write operations fail
     */
    async reInitialize(currentTaskId?: string): Promise<void> {
        await this.flushPendingState()
        const taskHistory = this._taskHistory
        this._taskHistory = null
        await Promise.all([this.dispose(), taskHistory?.dispose()])

        // Reinitialize from the same storage context
        if (StateManager.instance === this) StateManager.instance = null
        const reinitialized = await StateManager.initialize(this.storage)

        // If there's an active task, reload its settings on the newly published instance.
        if (currentTaskId) {
            await reinitialized.loadTaskSettings(currentTaskId)
        }
    }

    /**
     * Dispose of the state manager
     */
    private async dispose(): Promise<void> {
        if (this.persistenceTimeout) {
            clearTimeout(this.persistenceTimeout)
            this.persistenceTimeout = null
        }
        this.pendingGlobalState.clear()
        this.pendingSettings.clear()
        this.pendingSecrets.clear()
        this.pendingWorkspaceState.clear()
        this.pendingTaskState.clear()

        this.settingsRepositoryUnsubscribe?.()
        this.settingsRepositoryUnsubscribe = undefined
        const settingsRepository = this.settingsRepository
        this.settingsRepository = undefined
        const workspaceSettingsRepository = this.workspaceSettingsRepository
        this.workspaceSettingsRepository = undefined
        await Promise.all([settingsRepository?.dispose(), workspaceSettingsRepository?.dispose()])

        this.globalStateCache = {} as GlobalStateAndSettings
        this.settingsCache = {} as Settings
        this.settingsFallbackCache = {}
        this.settingsFallbackActive = true
        this.secretsCache = {} as Secrets
        this.workspaceStateCache = {} as LocalState
        this.taskStateCache.clear()
        this.activeTaskId = undefined
        this.remoteConfigCache = {} as GlobalStateAndSettings
        this.sessionOverrideCache = {}
        this.appliedSettingsRevision = 0

        this.isInitialized = false
    }

    /**
     * Private method to persist all pending state changes
     * Returns early if nothing is pending
     */
    private hasPendingState(): boolean {
        return (
            this.pendingGlobalState.size > 0 ||
            this.pendingSettings.size > 0 ||
            this.pendingSecrets.size > 0 ||
            this.pendingWorkspaceState.size > 0 ||
            this.pendingTaskState.size > 0
        )
    }

    private ensureMutationAllowed(): void {
        if (this.shuttingDown) {
            throw new Error("StateManager is shutting down")
        }
    }

    private persistPendingState(flushCosts?: FlushStoreCosts): Promise<void> {
        const operation = this.persistenceQueue.then(async () => {
            if (
                this.pendingGlobalState.size === 0 &&
                this.pendingSettings.size === 0 &&
                this.pendingSecrets.size === 0 &&
                this.pendingWorkspaceState.size === 0 &&
                this.pendingTaskState.size === 0
            ) {
                return
            }

            // Swap the dirty collections before writing. Mutations created while this
            // batch is in flight land in fresh collections and cannot be cleared by it.
            const pendingGlobalState = this.pendingGlobalState
            const pendingSettings = this.pendingSettings
            const pendingSecrets = this.pendingSecrets
            const pendingWorkspaceState = this.pendingWorkspaceState
            const pendingTaskState = this.pendingTaskState
            this.pendingGlobalState = new Set()
            this.pendingSettings = new Set()
            this.pendingSecrets = new Set()
            this.pendingWorkspaceState = new Set()
            this.pendingTaskState = new Map()

            const batch = ++this.persistenceBatchSequence
            try {
                await Promise.all([
                    this.timeStoreWrite(batch, "global", this.persistGlobalStateBatch(pendingGlobalState), flushCosts),
                    this.timeStoreWrite(batch, "settings", this.persistSettingsBatch(pendingSettings), flushCosts),
                    this.timeStoreWrite(batch, "secrets", this.persistSecretsBatch(pendingSecrets), flushCosts),
                    this.timeStoreWrite(batch, "workspace", this.persistWorkspaceStateBatch(pendingWorkspaceState), flushCosts),
                    this.timeStoreWrite(batch, "task", this.persistTaskStateBatch(pendingTaskState), flushCosts),
                ])
            } catch (error) {
                // A partially successful batch is safe to retry because each store writes
                // current cache values. Merge failed batch keys behind newer mutations.
                for (const key of pendingGlobalState) this.pendingGlobalState.add(key)
                for (const key of pendingSettings) this.pendingSettings.add(key)
                for (const key of pendingSecrets) this.pendingSecrets.add(key)
                for (const key of pendingWorkspaceState) this.pendingWorkspaceState.add(key)
                for (const [taskId, keys] of pendingTaskState) {
                    let currentKeys = this.pendingTaskState.get(taskId)
                    if (!currentKeys) {
                        currentKeys = new Set()
                        this.pendingTaskState.set(taskId, currentKeys)
                    }
                    for (const key of keys) currentKeys.add(key)
                }
                throw error
            }
        })

        // Keep later flushes ordered even when one caller observes a rejection.
        this.persistenceQueue = operation.catch(() => undefined)
        return operation
    }

    /**
     * Flush all pending state changes immediately to disk
     * Bypasses the debounced persistence and forces immediate writes
     */
    public async flushPendingState(): Promise<void> {
        const startedAt = performance.now()
        let drainPasses = 0
        const initialPending = {
            global: this.pendingGlobalState.size,
            settings: this.pendingSettings.size,
            secrets: this.pendingSecrets.size,
            workspace: this.pendingWorkspaceState.size,
            tasks: this.pendingTaskState.size,
        }
        // Cancel any pending timeout
        if (this.persistenceTimeout) {
            clearTimeout(this.persistenceTimeout)
            this.persistenceTimeout = null
        }

        // Mutations are normally allowed while a regular flush is in progress. Keep
        // draining until the queue and all dirty collections are empty; shutdown sets
        // shuttingDown first so no new mutation can be admitted during this loop.
        //
        // The accumulator is local to this call rather than shared state: two
        // controllers can flush concurrently, and a shared field would let one
        // call's batches be attributed to the other.
        const flushCosts: FlushStoreCosts = {}
        do {
            drainPasses++
            await this.persistPendingState(flushCosts)
            await this.settingsRepository?.flush()
        } while (this.hasPendingState())
        const durationMs = performance.now() - startedAt
        recordPerfPhase(PerfDomain.Settings, "state_flush", durationMs, {
            passes: drainPasses,
            initialGlobal: initialPending.global,
            initialSettings: initialPending.settings,
            initialSecrets: initialPending.secrets,
            initialWorkspace: initialPending.workspace,
            initialTasks: initialPending.tasks,
            dirtyScope: classifyDirtyScope(initialPending),
            slowestStore: attributeSlowestStore(durationMs, flushCosts),
        })
        if (Logger.isDebugEnabled()) {
            Logger.debug(
                `[SettingsPerf] phase=state_flush durationMs=${Math.round(performance.now() - startedAt)} passes=${drainPasses} initialGlobal=${initialPending.global} initialSettings=${initialPending.settings} initialSecrets=${initialPending.secrets} initialWorkspace=${initialPending.workspace} initialTasks=${initialPending.tasks}`,
            )
        }
    }

    /**
     * Schedule debounced persistence - simple timeout-based persistence
     */
    private scheduleDebouncedPersistence(): void {
        // Clear existing timeout if one is pending
        if (this.persistenceTimeout) {
            clearTimeout(this.persistenceTimeout)
        }

        // Schedule a new timeout to persist pending changes. Clear only this timer's
        // token so a mutation created during the write keeps its own debounce timer.
        const timeout = setTimeout(async () => {
            if (this.persistenceTimeout === timeout) {
                this.persistenceTimeout = null
            }
            try {
                await this.persistPendingState()
            } catch (error) {
                Logger.error("[StateManager] Failed to persist pending changes:", error)

                // Every registered controller hears about the failure, not only the last one.
                for (const callback of [...this.onPersistenceErrorCallbacks]) {
                    Promise.resolve()
                        .then(() => callback({ error }))
                        .catch((callbackError) =>
                            Logger.error("[StateManager] Persistence error callback failed:", callbackError),
                        )
                }
            }
        }, this.PERSISTENCE_DELAY_MS)
        this.persistenceTimeout = timeout
    }

    /**
     * Time one store write.
     *
     * The sample is always kept per batch so a reader can reject costs measured in
     * different batches. When the caller is draining a flush, the cost is also
     * added to that flush's accumulator: a flush can drain several batches, and
     * only the sum of the batches it actually wrote can say which store made it
     * slow.
     */
    private async timeStoreWrite(
        batch: number,
        store: PersistenceStore,
        write: Promise<void>,
        flushCosts?: FlushStoreCosts,
    ): Promise<void> {
        const startedAt = performance.now()
        try {
            await write
        } finally {
            const durationMs = performance.now() - startedAt
            this.lastBatchStoreCosts[store] = { batch, durationMs }
            if (flushCosts) flushCosts[store] = (flushCosts[store] ?? 0) + durationMs
        }
    }

    /**
     * Persist settings keys to settings/settings.json via StorageContext.
     */
    private async persistSettingsBatch(keys: Set<SettingsKey>): Promise<void> {
        if (keys.size === 0) {
            return
        }
        const repository = this.settingsRepository
        if (!repository) {
            throw new Error("Settings repository is not initialized")
        }
        const entries: Partial<Settings> = {}
        const settingsRecord = entries as Record<string, unknown>
        for (const key of keys) {
            settingsRecord[key as string] = (this.settingsCache as Record<string, unknown>)[key as string]
        }
        await repository.mutate(entries)
    }

    /**
     * Persist global state keys to the file-backed store.
     * Uses setBatch for efficiency (single disk write).
     */
    private async persistGlobalStateBatch(keys: Set<GlobalStateAndSettingsKey>): Promise<void> {
        // Separate taskHistory from regular global state.
        // taskHistory is persisted via TaskHistory.upsertTaskHistory()
        // (memory-level + flush timer) — skip it here to avoid full overwrites.
        const regularEntries: Record<string, any> = {}

        for (const key of keys) {
            if (key === "taskHistory") {
                // Mark dirty for periodic flush; do NOT write here
                // taskHistory handled by TaskHistory singleton — no dirty flag needed
            } else if (isSettingsKey(key as string)) {
                // Settings belong to the Settings document. An older build could have
                // queued one here, so drop it instead of writing a stale duplicate.
            } else {
                regularEntries[key] = this.globalStateCache[key]
            }
        }

        // Batch write all regular keys in a single disk operation
        if (Object.keys(regularEntries).length > 0) {
            await this.storage.globalStateBackingStore.setBatchAsync(regularEntries)
        }
    }

    /**
     * Private method to batch persist task state keys with a single write operation
     */
    private async persistTaskStateBatch(pendingTaskStates: Map<string, Set<SettingsKey>>): Promise<void> {
        if (pendingTaskStates.size === 0) {
            return
        }
        // Persist each task's settings independently
        await Promise.all(
            Array.from(pendingTaskStates.entries()).map(([taskId, keys]) => {
                if (keys.size === 0) {
                    return Promise.resolve()
                }
                const taskCache = this.taskStateCache.get(taskId)
                const settingsToWrite: Record<string, any> = {}
                for (const key of keys) {
                    settingsToWrite[key] = taskCache?.[key]
                }
                return writeTaskSettingsToStorage(taskId, settingsToWrite)
            }),
        )
    }

    /**
     * Persist secrets to the file-backed store.
     * Uses setBatch for efficiency (single disk write).
     */
    private async persistSecretsBatch(keys: Set<SecretKey>): Promise<void> {
        const entries: Record<string, string | undefined> = {}
        for (const key of keys) {
            const value = this.secretsCache[key]
            entries[key] = value || undefined // Convert empty strings to undefined (delete)
        }
        await this.storage.secrets.setBatchAsync(entries)
    }

    /**
     * Persist workspace state to the file-backed store.
     * Uses setBatch for efficiency (single disk write).
     */
    private async persistWorkspaceStateBatch(keys: Set<LocalStateKey>): Promise<void> {
        const entries: Record<string, any> = {}
        for (const key of keys) {
            entries[key] = this.workspaceStateCache[key]
        }
        await this.storage.workspaceState.setBatchAsync(entries)
    }

    /**
     * Private method to populate cache with all extension state without triggering persistence
     * Used during initialization
     */
    private populateCache(globalState: GlobalState, secrets: Secrets, workspaceState: LocalState): void {
        Object.assign(this.globalStateCache, globalState)
        Object.assign(this.secretsCache, secrets)
        Object.assign(this.workspaceStateCache, workspaceState)
    }

    /** Resolve a setting for one explicit task without consulting activeTaskId. */
    private getSettingWithOverrideForTask<K extends keyof Settings>(key: K, taskId?: string): Settings[K] {
        if (isAwayPreference(key)) return this.getCanonicalSettingsKey(key)
        const remoteValue = this.remoteConfigCache[key]
        if (remoteValue !== undefined) {
            return remoteValue
        }
        if (this.sessionOverrideCache[key] !== undefined) {
            return this.sessionOverrideCache[key]
        }
        // Look up the active task's cache to support per-task settings isolation
        if (taskId) {
            const taskCache = this.taskStateCache.get(taskId)
            const taskValue = taskCache?.[key]
            if (taskValue !== undefined) {
                return taskValue
            }
        }
        const workspaceValue = this.workspaceSettingsRepository?.readSnapshot().values[key]
        if (workspaceValue !== undefined) {
            return workspaceValue
        }
        if (this.settingsCache[key] !== undefined) {
            return this.settingsCache[key]
        }
        return this.resolveSettingsFallback(key)
    }

    /**
     * Helper to get a secret value
     */
    private getSecret<K extends keyof Secrets>(key: K): Secrets[K] {
        return this.secretsCache[key]
    }

    private readProfileBinding(source: Partial<Settings> | undefined, mode: "plan" | "act"): ProfileBinding | undefined {
        const profileId = mode === "plan" ? source?.planModeProfileId : source?.actModeProfileId
        const profileName = mode === "plan" ? source?.planModeProfile : source?.actModeProfile
        return profileId !== undefined || profileName !== undefined ? { profileId, profileName } : undefined
    }

    private selectUnifiedProfileBinding(bindings: ProfileBindings, mode: "plan" | "act"): ProfileBinding | undefined {
        const current = bindings[mode]
        const alternate = bindings[mode === "plan" ? "act" : "plan"]
        const complete = (binding: ProfileBinding | undefined): boolean =>
            binding?.profileId !== undefined && binding.profileName !== undefined
        return complete(current) ? current : complete(alternate) ? alternate : (current ?? alternate)
    }

    /**
     * Profile binding for each mode, resolved through the given layers in order.
     *
     * The Task's own choice wins; otherwise the workspace's applies, then the
     * global one. With one shared model the binding of the effective mode stands
     * for both modes, which is what a single-model setting means.
     */
    private resolveProfileBindings(read: <K extends keyof Settings>(key: K) => Settings[K]): ProfileBindings {
        const bindings: ProfileBindings = {
            plan: this.readProfileBinding(
                { planModeProfileId: read("planModeProfileId"), planModeProfile: read("planModeProfile") },
                "plan",
            ),
            act: this.readProfileBinding(
                { actModeProfileId: read("actModeProfileId"), actModeProfile: read("actModeProfile") },
                "act",
            ),
        }
        // The single-model setting describes the binding it sits beside, so it
        // resolves through the same layers rather than the global document alone.
        if (read("planActSeparateModelsSetting")) return bindings
        const mode = read("mode") === "plan" ? "plan" : "act"
        const binding = this.selectUnifiedProfileBinding(bindings, mode)
        return { plan: binding, act: binding }
    }

    /**
     * Read one key from the first layer that defines it.
     *
     * A layer that leaves the key unset is skipped, never substituted, so the
     * returned scope always names the layer that actually answered.
     */
    private readScopedSetting<K extends keyof Settings>(
        key: K,
        layers: readonly ApiConfigurationScope[],
        taskId?: string,
    ): { value: Settings[K] | undefined; scope?: ApiConfigurationScope } {
        // Away preferences live in their own snapshot and inherit from no scope.
        if (isAwayPreference(key)) return { value: this.getCanonicalSettingsKey(key), scope: "global" }
        for (const layer of layers) {
            const value = this.readLayerValue(layer, key, taskId)
            if (value !== undefined) return { value, scope: layer }
        }
        return { value: undefined }
    }

    private readLayerValue<K extends keyof Settings>(
        layer: ApiConfigurationScope,
        key: K,
        taskId?: string,
    ): Settings[K] | undefined {
        switch (layer) {
            case "remote":
                return (this.remoteConfigCache as Record<string, unknown>)[key as string] as Settings[K] | undefined
            case "session":
                return (this.sessionOverrideCache as Record<string, unknown>)[key as string] as Settings[K] | undefined
            case "task": {
                if (!taskId) return undefined
                const cache = this.taskStateCache.get(taskId) as Record<string, unknown> | undefined
                return cache?.[key as string] as Settings[K] | undefined
            }
            case "workspace": {
                const values = this.workspaceSettingsRepository?.readSnapshot().values as Record<string, unknown> | undefined
                return values?.[key as string] as Settings[K] | undefined
            }
            case "global":
                return this.settingsCache[key]
        }
    }

    /** Whether the Task itself bound a Profile for that mode. */
    private taskBoundProfile(taskId: string, mode: "plan" | "act"): boolean {
        if (!taskId) return false
        const cache = this.taskStateCache.get(taskId) as Record<string, unknown> | undefined
        if (!cache) return false
        const profileId = mode === "plan" ? cache.planModeProfileId : cache.actModeProfileId
        const profileName = mode === "plan" ? cache.planModeProfile : cache.actModeProfile
        return profileId !== undefined || profileName !== undefined
    }

    /**
     * Construct API configuration from cached component keys.
     * Additionally fills in apiKey fields from data/secrets/api_keys.json
     * for any enabled profiles whose keys are missing from secretsCache.
     */
    private constructApiConfiguration(
        layers: readonly ApiConfigurationScope[],
        taskId?: string,
        sources?: Partial<Record<keyof ApiConfiguration, ApiConfigurationScope>>,
    ): ApiConfiguration {
        const read = <K extends keyof Settings>(key: K): Settings[K] => {
            const resolved = this.readScopedSetting(key, layers, taskId)
            if (sources !== undefined && resolved.value !== undefined && resolved.scope !== undefined) {
                sources[key as keyof ApiConfiguration] = resolved.scope
            }
            return resolved.value ?? this.resolveSettingsFallback(key)
        }

        // Secrets are process-wide credentials, not a Settings scope.
        const secrets = Object.fromEntries(SecretKeys.map((key) => [key, this.getSecret(key)])) as Secrets

        // Preserve legacy fallback behavior for LiteLLM API key:
        // if a remoteLiteLlmApiKey is set (via remote config), it should
        // take precedence over the local liteLlmApiKey.
        const remoteLiteLlmApiKey = this.secretsCache.remoteLiteLlmApiKey
        if (remoteLiteLlmApiKey !== undefined && remoteLiteLlmApiKey !== null && remoteLiteLlmApiKey !== "") {
            secrets.liteLlmApiKey = remoteLiteLlmApiKey
        }

        // Supplement apiKey fields from api_keys.json for enabled profiles.
        // This ensures apiKeys written by other clients (CLI, JetBrains) are
        // visible even if they haven't been synced to the legacy secretsCache.
        try {
            const profiles = readApiProfiles()
            for (const p of profiles) {
                if (!p.enabled) continue
                const apiKey = (p as any).apiKey as string | undefined
                if (!apiKey) continue
                const apiKeyField = PROVIDER_API_KEY_MAP[p.provider]
                if (apiKeyField && !secrets[apiKeyField as keyof Secrets]) {
                    ;(secrets as Record<string, string | undefined>)[apiKeyField] = apiKey
                }
            }
        } catch {
            // If api_profiles.json can't be read, fall back to secretsCache only
        }

        // Reasoning and service-tier overrides are Task-local by definition: they
        // never become global defaults, so they are read from the Task alone.
        const taskCache = taskId ? this.taskStateCache.get(taskId) : undefined
        const planModeReasoningOverride = taskReasoningOverrideFromFields({
            kind: taskCache?.planModeReasoningOverrideKind,
            effort: taskCache?.planModeReasoningOverrideEffort,
            budgetTokens: taskCache?.planModeThinkingBudgetTokens,
        })
        const actModeReasoningOverride = taskReasoningOverrideFromFields({
            kind: taskCache?.actModeReasoningOverrideKind,
            effort: taskCache?.actModeReasoningOverrideEffort,
            budgetTokens: taskCache?.actModeThinkingBudgetTokens,
        })
        const planModeServiceTierOverride = taskServiceTierOverrideFromFields({
            kind: taskCache?.planModeServiceTierOverrideKind,
            tier: taskCache?.planModeServiceTierOverrideTier,
        })
        const actModeServiceTierOverride = taskServiceTierOverrideFromFields({
            kind: taskCache?.actModeServiceTierOverrideKind,
            tier: taskCache?.actModeServiceTierOverrideTier,
        })

        const profileBindings = this.resolveProfileBindings(read)

        return {
            workspaceId: this.storage.workspaceId,
            planModeProfileId: profileBindings.plan?.profileId,
            planModeProfile: profileBindings.plan?.profileName,
            actModeProfileId: profileBindings.act?.profileId,
            actModeProfile: profileBindings.act?.profileName,
            imageProfileId: read("imageProfileId"),
            imageProfile: read("imageProfile"),
            ...(planModeReasoningOverride && { planModeReasoningOverride }),
            ...(actModeReasoningOverride && { actModeReasoningOverride }),
            ...(planModeServiceTierOverride && { planModeServiceTierOverride }),
            ...(actModeServiceTierOverride && { actModeServiceTierOverride }),
            requestTimeoutMs: read("requestTimeoutMs"),
            streamIdleTimeoutSeconds: read("streamIdleTimeoutSeconds"),
            enableParallelToolCalling: read("enableParallelToolCalling"),
        } satisfies ApiConfiguration
    }

    /**
     * Get all global state entries (for debugging/inspection)
     */
    public getAllGlobalStateEntries(): Record<string, unknown> {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        return { ...this.globalStateCache }
    }

    /**
     * Get all workspace state entries (for debugging/inspection)
     */
    public getAllWorkspaceStateEntries(): Record<string, unknown> {
        if (!this.isInitialized) {
            throw new Error(STATE_MANAGER_NOT_INITIALIZED)
        }
        return { ...this.workspaceStateCache }
    }

    /** TaskHistory instance backed by the shared SQLite UnifyStore database. */
    get taskHistory(): TaskHistory {
        if (!this._taskHistory) {
            throw new Error("TaskHistory not initialized.")
        }
        return this._taskHistory
    }
}

/**
 * Load the full task history from disk in the background and update the cache.
 * This runs after initialization completes so that the UI can render immediately
 * with just the recent 5 items loaded during startup.
 *
 * @param stateManager The StateManager instance to update
 */
async function _loadFullTaskHistoryAsync(stateManager: StateManager): Promise<void> {
    try {
        const fullHistory = await stateManager.taskHistory.getDeduplicated()
        // Update cache with full history in a single atomic operation
        stateManager.setGlobalStateBatch({ taskHistory: fullHistory })
    } catch (error) {
        Logger.warn("[StateManager] Failed to load full task history in background:", error)
    }
}

import path from "node:path"
import { buildPreferredLanguageInstructions } from "@core/prompts/generators/preferred-language"
import { PromptProfile } from "@core/prompts/profiles/types"
import { DEFAULT_ENVIRONMENT_RESET_INTERVAL } from "@shared/environment-reset"
import { DEFAULT_FOCUS_CHAIN_SETTINGS, type FocusChainSettings } from "@shared/FocusChainSettings"
import { VcsType } from "@shared/multi-root/types"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ActiveTaskContext } from "../active-tasks/ActiveTaskContextProvider"
import { CompositeCompactionLanding, PromptStateCompactionLanding } from "../compaction/CompactionSummaryLanding"
import { type FocusChainInstructionPort, FocusChainManager } from "../focus-chain"
import { TaskCommandDirectory } from "../session/TaskCommandDirectory"
import { TaskEnvironmentOwner, type TaskEnvironmentOwnerOptions } from "../session/TaskEnvironmentOwner"
import { DefaultToolHandlerState } from "../tools/state/ToolHandlerState"

vi.mock("@services/glob/list-files", () => ({ listTopLevelFilesSync: () => [[], false] }))
vi.mock("@utils/tabFiltering", () => ({ filterExistingFiles: async (paths: string[]) => paths }))
vi.mock("@core/context/context-management/context-window-utils", () => ({
    getContextWindowInfo: () => ({ contextWindow: 128000 }),
}))
vi.mock("@shared/resolve-prompt-profile", () => ({ resolvePromptProfile: () => PromptProfile.Standard }))

function fixture(interval: number, focus?: FocusChainSettings, restored = false) {
    const cwd = path.resolve("app")
    const other = path.resolve("other")
    const linked = path.resolve("linked")
    const trees = [{ path: linked, branch: "feature" }]
    const directory = new TaskCommandDirectory(cwd, restored ? { restored: { rootPath: other, worktree: trees[0] } } : {})
    const tabs = [path.join(cwd, "a.ts"), path.join(cwd, "b.ts")]
    const task = new DefaultToolHandlerState()
    task.currentFocusChainChecklist = "# Plan\n- [ ] one\n- [ ] two"
    const settings = {
        preferredLanguage: "auto",
        uiLanguage: "auto",
        environmentResetInterval: interval,
        focusChainSettings: focus ?? { enabled: true },
    }
    const stateManager = { getGlobalSettingsKey: (key: keyof typeof settings) => settings[key], getGlobalStateKey: () => true }
    const manager =
        focus &&
        new FocusChainManager({
            taskId: "task-1",
            taskState: task,
            getMode: () => "act",
            stateManager: stateManager as unknown as TaskEnvironmentOwnerOptions["stateManager"],
            focusChainSettings: focus,
            postStateToWebview: async () => {},
            say: async () => undefined,
        })
    const commands = [
        { id: "job", functionId: "command-1", command: "sample", lineCount: 0, lastApiSentLineCount: 0, status: "running" },
    ]
    const edits: { seq: number; path: string }[] = []
    const files = { readFileChanges: (after: number) => edits.filter((entry) => entry.seq > after) }
    const peer = { taskId: "peer-1", summary: "Example", phase: "running", files }
    const active = new ActiveTaskContext()
    const received: string[] = []
    const focusChain: FocusChainInstructionPort = {
        beginRequest: (id) => {
            if (id) received.push(id)
            manager?.beginRequest(id)
        },
        project: (options) => manager?.projectInstructions(options) ?? "",
    }
    const promptSettings = () => ({ preferredLanguage: buildPreferredLanguageInstructions(settings.preferredLanguage) })
    let baseline = promptSettings()
    const owner = new TaskEnvironmentOwner({
        getPromptSettings: () => ({ baseline, current: promptSettings() }),
        taskId: "task-1",
        cwd,
        directory,
        settings: { mode: "act" },
        host: {
            getHostVersion: async () => ({ platform: "Test", clineVersion: "1.2.3" }),
            getVisibleFiles: async () => [],
            getOpenTabs: async () => [...tabs],
            getWorktrees: async (root: string) => (root === other ? trees : []),
            captureActiveTasks: () => active.capture({ currentCwd: cwd, controllers: [{ describeActiveTask: () => peer }] }),
        },
        stateManager,
        workspaceManager: {
            getRoots: () => [cwd, other].map((root) => ({ path: root, vcs: VcsType.Git })),
            buildWorkspacesJson: async () => undefined,
        },
        api: { current: () => ({ getModel: () => ({ id: "test", info: {} }) }) },
        messages: { clineMessages: [] },
        ignoreController: { filterPaths: (paths: string[]) => paths },
        toolState: task,
        services: {
            fileContextTracker: { peekRecentlyModifiedFiles: () => ({ files: [] }), acknowledgeRecentlyModifiedFiles: vi.fn() },
        },
        terminals: { getTerminals: () => [] },
        subagents: { getSubagentJobManager: () => ({ listJobs: () => [] }) },
        commands: {
            listBackgroundCommands: () => commands,
            markBackgroundCommandOutputSent: (counts: { lineCount: number }[]) => {
                if (counts[0]) commands[0].lastApiSentLineCount = counts[0].lineCount
            },
        },
        focusChain,
    } as unknown as TaskEnvironmentOwnerOptions)
    const signal = new AbortController().signal
    const render = (turnId: string) => owner.render({ signal, turnId })
    return {
        owner,
        directory,
        cwd,
        linked,
        other,
        trees,
        tabs,
        commands,
        task,
        edits,
        received,
        signal,
        render,
        settings,
        refresh: () => {
            baseline = promptSettings()
        },
    }
}

describe("task environment across confirmed requests", () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"] })
    })
    afterEach(() => {
        vi.useRealTimers()
    })

    it("emits only changed entries, including removals, output and repeated peer edits", async () => {
        const h = fixture(0)
        const first = await h.render("one")
        expect(first.text).toContain(`(${h.other})\n- ${h.linked}: feature`)
        expect(first.text).toContain("command-1")
        first.acknowledge?.()
        expect((await h.render("idle")).text).toBe("")
        h.tabs.shift()
        h.tabs.push(path.join(h.cwd, "new.ts"))
        h.edits.push({ seq: 1, path: "edit.ts" })
        h.commands[0].lineCount++
        h.task.currentFocusChainChecklist = "# Plan\n- [x] one\n- [ ] two"
        const changed = await h.render("two")
        expect(changed.text).toContain("Removed: a.ts")
        expect(changed.text).toContain("new.ts")
        expect(changed.text).not.toContain("b.ts")
        expect(changed.text).toContain("edit.ts")
        expect(changed.text).toContain("+1 line")
        expect(changed.text).toContain("[x] one")
        expect(changed.text).not.toContain("[ ] two")
        changed.acknowledge?.()
        expect((await h.render("idle2")).text).toBe("")
        h.edits.push({ seq: 2, path: "edit.ts" })
        h.trees.pop()
        const next = await h.render("three")
        expect(next.text).toContain("edit.ts")
        expect(next.text).toContain(`Removed: ${h.linked}`)
        expect(next.text).not.toContain("command-1")
    })

    it("delivers language edits once, not on startup, unchanged rounds or full snapshots", async () => {
        const h = fixture(3)
        const first = await h.render("start")
        expect(first.text).not.toMatch(/# Preferred Language/)
        first.acknowledge?.()
        h.settings.uiLanguage = "zh-CN"
        expect((await h.render("ui-only")).text).toBe("")

        h.settings.preferredLanguage = "Simplified Chinese - 简体中文"
        const preview = await h.owner.preview({ signal: h.signal })
        expect(preview?.text).toMatch(/<environment_details>.*zh-CN.*<\/environment_details>/s)
        h.settings.preferredLanguage = "auto"
        expect((await h.render("reverted")).text).toBe("")
        h.settings.preferredLanguage = "Simplified Chinese - 简体中文"
        const changed = await h.render("changed")
        expect(changed.text).toBe(preview?.text)
        changed.acknowledge?.()
        const unchanged = await h.render("unchanged")
        expect(unchanged.text).toBe("")
        unchanged.acknowledge?.()
        const full = await h.render("periodic")
        expect(full.text).toContain("command-1")
        expect(full.text).not.toMatch(/Preferred Language|zh-CN/)
        full.acknowledge?.()

        h.settings.preferredLanguage = "auto"
        const automatic = await h.render("back-to-auto")
        expect(automatic.text).toMatch(/# Preferred Language\s+Auto:/)
        automatic.acknowledge?.()
        expect((await h.render("same")).text).toBe("")
    })

    it("drops unsent edits on prompt refresh and compares new edits with the replacement prompt", async () => {
        const h = fixture(0)
        ;(await h.render("start")).acknowledge?.()
        h.settings.preferredLanguage = "Simplified Chinese - 简体中文"
        const obsolete = await h.render("old")
        expect(obsolete.text).toContain("zh-CN")
        h.refresh()
        const refreshed = await h.render("refreshed")
        expect(refreshed.text).toBe("")
        refreshed.acknowledge?.()
        obsolete.acknowledge?.()
        h.settings.preferredLanguage = "English"
        const edited = await h.render("edited")
        expect(edited.text).toMatch(/\ben\b/)
        edited.acknowledge?.()
        h.settings.preferredLanguage = "auto"
        h.refresh()
        expect((await h.render("second-refresh")).text).toBe("")
        h.owner.reset()
        expect((await h.render("after-compaction")).text).not.toMatch(/Preferred Language/)
    })

    it("does not consume the directory or counter on preview, retry or late receipt", async () => {
        const h = fixture(2)
        const initial = await h.render("one")
        initial.acknowledge?.()
        initial.acknowledge?.()
        h.directory.beginSelection()({ rootPath: h.other, worktree: h.trees[0] })
        const preview = await h.owner.preview({ signal: h.signal })
        const dropped = await h.render("two")
        expect(preview).toEqual({ text: dropped.text })
        expect(dropped.text).not.toContain("command-1")
        expect(dropped.text).toContain(h.linked)
        const sent = await h.render("two")
        expect(sent.workingDirectory).toBe(h.linked)
        expect(sent.text).toBe(dropped.text)
        sent.acknowledge?.()
        dropped.acknowledge?.()
        expect(h.received).toEqual(["one", "two"])
        const reset = await h.render("three")
        expect(reset.text).toContain("command-1")
        expect(reset.text).toContain(h.linked)
        reset.acknowledge?.()
        expect((await h.render("four")).text).toBe("")
    })

    it("delivers TODO reminders on confirmed rounds without consuming them on preview or retry", async () => {
        const focus = { ...DEFAULT_FOCUS_CHAIN_SETTINGS, remindClineInterval: 10 }
        const h = fixture(0, focus)
        const start = Date.now()
        h.task.currentInProgressItemIndex = 1
        h.task.focusChainTiming = {
            run: { elapsedMs: 0, lastCompletionMs: 0, current: 1, itemMs: [0, 0], activeSince: start },
        }
        for (const id of ["one", "two", "three"]) {
            const round = await h.render(id)
            expect(round.reminder).toBeUndefined()
            round.acknowledge?.()
        }
        const fourth = await h.render("four")
        expect(fourth.text).toBe("")
        expect(fourth.reminder).toContain("task_progress")
        expect(fourth.reminder).not.toMatch(/phase_report|focus_chain_reminder|kind=/)
        fourth.acknowledge?.()
        vi.setSystemTime(start + 36 * 60_000)
        const preview = await h.owner.preview({ signal: h.signal })
        expect(preview?.reminder).toContain("phase_report")
        expect(preview?.reminder).not.toMatch(/slow_item|focus_chain_reminder|kind=/)
        const dropped = await h.render("five")
        const retry = await h.render("five")
        expect(preview).toEqual({ text: dropped.text, reminder: dropped.reminder })
        expect(preview).toEqual({ text: retry.text, reminder: retry.reminder })
        expect(retry.text).not.toContain("phase_report")
        retry.acknowledge?.()
        dropped.acknowledge?.()
        expect(h.task.apiRequestCount).toBe(5)
        expect((await h.render("six")).reminder).toBeUndefined()
        expect(h.task.blockNextToolCalls).toBe(false)
        h.task.todoListWasUpdatedByUser = true
        const edited = await h.render("edit")
        expect(edited.reminder).toContain("task_progress")
        expect(h.task.todoListWasUpdatedByUser).toBe(true)
        edited.acknowledge?.()
        expect((await h.render("after-edit")).reminder).toBeUndefined()
        focus.enabled = false
        vi.setSystemTime(start + 72 * 60_000)
        const disabled = await h.render("disabled")
        expect(disabled.reminder).toBeUndefined()
        disabled.acknowledge?.()
        expect(h.task.apiRequestCount).toBe(6)
    })

    it.each([DEFAULT_ENVIRONMENT_RESET_INTERVAL, 1, 256])("respects the %i turn boundary", async (interval) => {
        const h = fixture(interval)
        ;(await h.render("initial")).acknowledge?.()
        const turns = interval || 257
        for (let turn = 1; turn <= turns; turn++) {
            const round = await h.render(String(turn))
            expect(round.text.includes("command-1")).toBe(turn === interval)
            round.acknowledge?.()
        }
    })

    it("reports context pressure once until it clears or a full refresh is due", async () => {
        const h = fixture(0)
        const initial = await h.render("first")
        expect(initial.includeWarning?.("pressure")).toBe(true)
        initial.acknowledge?.()
        const unchanged = await h.render("same")
        expect(unchanged.includeWarning?.("pressure")).toBe(false)
        unchanged.acknowledge?.()
        ;(await h.render("clear")).acknowledge?.()
        expect((await h.render("again")).includeWarning?.("pressure")).toBe(true)
    })

    it("starts a reopened task in its persisted worktree", async () => {
        const h = fixture(0, undefined, true)
        expect(h.directory.location).toEqual({ rootPath: h.other, worktree: h.trees[0] })
        const first = await h.render("one")
        expect(first.workingDirectory).toBe(h.linked)
        expect(h.directory.contextLocation.worktree?.path).toBe(h.linked)
    })

    it("resets only on successful summary landing and fences the previous context", async () => {
        const h = fixture(0, DEFAULT_FOCUS_CHAIN_SETTINGS)
        ;(await h.render("one")).acknowledge?.()
        h.directory.beginSelection()({ rootPath: h.other, worktree: h.trees[0] })
        ;(await h.render("two")).acknowledge?.()
        ;(await h.render("three")).acknowledge?.()
        const stale = await h.render("old")
        expect(stale.reminder).toContain("task_progress")
        const landing = new PromptStateCompactionLanding(
            { requestRefresh: vi.fn() },
            { recordCompactionResult: vi.fn() },
            h.owner,
        )
        const input = { summary: "short", compactionId: "compact", attempt: "a" }
        const failed = new CompositeCompactionLanding([{ land: async () => Promise.reject(new Error("failed")) }, landing])
        await expect(failed.land(input)).rejects.toThrow()
        expect((await h.render("retry")).text).toBe("")
        expect(h.directory.contextLocation.rootPath).toBe(h.cwd)
        await landing.land(input)
        stale.acknowledge?.()
        const refreshed = await h.render("new")
        expect(h.directory.contextLocation.worktree?.path).toBe(h.linked)
        expect(refreshed.text).toContain("command-1")
        expect(refreshed.text).toContain(h.task.currentFocusChainChecklist)
        expect(refreshed.text).not.toContain(stale.reminder)
        expect(refreshed.reminder).toBe(stale.reminder)
        refreshed.acknowledge?.()
        expect(h.received).toEqual(["one", "two", "three", "new"])
        const delta = await h.render("delta")
        expect(delta.text).toBe("")
        expect(delta.reminder).toBeUndefined()
    })
})

import { openAiModels } from "@shared/api"
import { AvailableModelsResponse } from "@shared/proto/dline/models"
import { ApiProfile } from "@shared/proto/dline/profile"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { beforeAll, beforeEach, expect, it, vi } from "vitest"
import { OpenAIProvider } from "@/components/settings/providers/OpenAIProvider"
import { TaskDraftRuntimeProvider } from "@/context/TaskDraftRuntimeContext"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { ChatInputRuntimeControls } from "./ChatInputRuntimeControls"

const fixture = vi.hoisted(() => ({
    taskId: "",
    override: "",
    locked: false,
    showSettings: false,
    baseUrl: "https://bound.invalid",
    mode: "plan",
    provider: "deepseek",
    single: false,
    separateProfiles: false,
    read: vi.fn(),
    list: vi.fn(),
    account: vi.fn(),
    save: vi.fn(),
}))
vi.mock("@/context/ExtensionStateContext", async () => ({
    ExtensionStateContext: (await import("react")).createContext(undefined),
    useExtensionState: () => ({
        taskViewState: fixture.taskId ? { taskId: fixture.taskId } : undefined,
        apiConfiguration: {
            planModeProfileId: fixture.separateProfiles ? "p-plan" : "p",
            actModeProfileId: fixture.separateProfiles ? "p-act" : "p",
            planModeModelOverride: fixture.override || undefined,
        },
        mode: fixture.mode,
        showSettings: fixture.showSettings,
        taskLockStatus: { isLocked: fixture.locked },
    }),
}))
vi.mock("@/components/settings/providers/useApiProfiles", () => {
    const profile = (id: string, modelId: string) => ({
        id,
        enabled: true,
        provider: fixture.provider,
        modelId,
        baseUrl: fixture.baseUrl,
        ...(fixture.provider === "opencode" && { opencode: { mode: 2 } }),
        ...(fixture.provider === "openai-codex" && { openaiCodex: { serviceTierEnabled: true } }),
    })
    return {
        useApiProfiles: () => ({
            loaded: true,
            profiles: fixture.separateProfiles
                ? [profile("p-act", "act-base"), profile("p-plan", "plan-base")]
                : [profile("p", "base")],
        }),
    }
})
function catalog(profileId: string, ids: string[]) {
    const provider = fixture.provider === "opencode" ? "opencode-go" : fixture.provider
    const models = ids.map((id) => {
        if (id === "other") return { id, capabilities: { thinking: { supported: true, mode: "effort", effortLevels: ["high"] } } }
        return openAiModels[id] ?? { id, capabilities: { supportsReasoning: false } }
    })
    return AvailableModelsResponse.create({
        status: { profileId, hasSnapshot: true, stale: true, listedIds: ids.filter((id) => id.startsWith("vendor/")) },
        providers: [{ provider, models, defaultModelId: "base" }],
    })
}
vi.mock("@/services/grpc-client", () => ({
    StateServiceClient: { updateTaskSettings: fixture.save },
    ModelsServiceClient: {
        getAvailableModels: fixture.read,
        refreshProviderModels: fixture.list,
        refreshOpenAiCodexModels: fixture.account,
    },
}))

beforeAll(() => {
    HTMLElement.prototype.scrollIntoView ??= vi.fn()
    HTMLElement.prototype.hasPointerCapture ??= () => false
})

beforeEach(() => {
    Object.assign(fixture, {
        taskId: "",
        override: "",
        locked: false,
        showSettings: false,
        baseUrl: "https://bound.invalid",
        single: false,
        mode: "plan",
        provider: "deepseek",
        separateProfiles: false,
    })
    fixture.read
        .mockReset()
        .mockImplementation(async ({ profileId }) => catalog(profileId, fixture.single ? ["base"] : ["base", "other"]))
    fixture.save.mockReset().mockResolvedValue({})
    fixture.list.mockReset().mockResolvedValue({ values: [] })
    fixture.account.mockReset().mockResolvedValue({ models: [] })
})

function controls(language: "en" | "zh-CN") {
    return (
        <UiLanguageProvider language={language}>
            <ChatInputRuntimeControls profileControl={null} />
        </UiLanguageProvider>
    )
}

function draftControls(language: "en" | "zh-CN") {
    return (
        <TaskDraftRuntimeProvider>
            <UiLanguageProvider language={language}>
                <ChatInputRuntimeControls profileControl={null} />
            </UiLanguageProvider>
        </TaskDraftRuntimeProvider>
    )
}

it("limits the model control to tasks, switches the selected mode's capabilities and clears the override", async () => {
    const view = render(controls("en"))
    expect(screen.queryByRole("combobox")).toBeNull()
    fixture.taskId = "task-1"
    view.rerender(controls("en"))
    const trigger = screen.getByRole("combobox", { name: "Task model" })
    expect(trigger).toHaveTextContent("base")
    fireEvent.keyDown(trigger, { key: "Enter" })
    expect(await screen.findByRole("combobox", { name: "Model ID" })).toHaveFocus()
    fireEvent.keyDown(await screen.findByRole("option", { name: "other" }), { key: "Enter" })
    await waitFor(() =>
        expect(fixture.save).toHaveBeenCalledWith(
            expect.objectContaining({ taskId: "task-1", settings: expect.objectContaining({ planModeModelOverride: "other" }) }),
        ),
    )
    fixture.override = "other"
    view.rerender(controls("zh-CN"))
    const switched = screen.getByRole("combobox", { name: "任务模型" })
    expect(switched).toHaveTextContent("other")
    expect(screen.getByRole("combobox", { name: "任务思考覆盖设置" })).toBeVisible()
    fireEvent.keyDown(switched, { key: "Enter" })
    fireEvent.keyDown(await screen.findByRole("option", { name: "base（跟随 Profile）" }), { key: "Enter" })
    await waitFor(() => expect(fixture.save.mock.calls.at(-1)?.[0].settings.planModeModelOverride).toBe(""))
    fixture.override = ""
    fixture.locked = true
    view.rerender(controls("en"))
    expect(screen.getByRole("combobox", { name: "Task model" })).toBeDisabled()
    expect(screen.queryByRole("combobox", { name: "Task thinking override" })).toBeNull()
})

it("keeps Recent-screen temporary choices per mode without persisting them", async () => {
    fixture.mode = "act"
    fixture.provider = "openai-codex"
    const view = render(draftControls("en"))
    const model = screen.getByRole("combobox", { name: "Task model" })
    expect(model).toHaveTextContent("base")
    fireEvent.click(model)
    fireEvent.keyDown(await screen.findByRole("option", { name: "other" }), { key: "Enter" })
    await waitFor(() => expect(model).toHaveTextContent("other"))
    expect(fixture.save).not.toHaveBeenCalled()

    const thinking = screen.getByRole("combobox", { name: "Task thinking override" })
    fireEvent.click(thinking)
    fireEvent.keyDown(await screen.findByRole("option", { name: "High" }), { key: "Enter" })
    await waitFor(() => expect(thinking).toHaveTextContent("High"))
    expect(fixture.save).not.toHaveBeenCalled()

    const tier = screen.getByRole("button", { name: "Task service tier" })
    expect(tier).toHaveAttribute("data-service-tier-label", "No Task override")
    fireEvent.click(tier)
    fireEvent.click(await screen.findByRole("option", { name: "Priority" }))
    await waitFor(() => expect(tier).toHaveAttribute("data-service-tier-label", "Priority"))
    expect(fixture.save).not.toHaveBeenCalled()

    fixture.mode = "plan"
    view.rerender(draftControls("en"))
    expect(screen.getByRole("combobox", { name: "Task model" })).toHaveTextContent("base")
    expect(screen.queryByRole("combobox", { name: "Task thinking override" })).toBeNull()
    expect(screen.getByRole("button", { name: "Task service tier" })).toHaveAttribute(
        "data-service-tier-label",
        "No Task override",
    )

    fixture.mode = "act"
    view.rerender(draftControls("en"))
    expect(screen.getByRole("combobox", { name: "Task model" })).toHaveTextContent("other")
    expect(screen.getByRole("combobox", { name: "Task thinking override" })).toHaveTextContent("High")
    expect(screen.getByRole("button", { name: "Task service tier" })).toHaveAttribute("data-service-tier-label", "Priority")
    expect(fixture.save).not.toHaveBeenCalled()
})

it("follows each mode’s own Profile when Act and Plan use separate Profiles", async () => {
    fixture.separateProfiles = true
    fixture.mode = "act"
    const view = render(draftControls("en"))
    expect(screen.getByRole("combobox", { name: "Task model" })).toHaveTextContent("act-base")
    fireEvent.click(screen.getByRole("combobox", { name: "Task model" }))
    fireEvent.keyDown(await screen.findByRole("option", { name: "other" }), { key: "Enter" })
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Task model" })).toHaveTextContent("other"))

    fixture.mode = "plan"
    view.rerender(draftControls("en"))
    expect(screen.getByRole("combobox", { name: "Task model" })).toHaveTextContent("plan-base")

    fixture.mode = "act"
    view.rerender(draftControls("en"))
    expect(screen.getByRole("combobox", { name: "Task model" })).toHaveTextContent("other")
    expect(fixture.save).not.toHaveBeenCalled()
})

it("shows Apply only for nonblank input and preserves the draft across language changes", async () => {
    fixture.taskId = "draft-task"
    const view = render(controls("en"))
    fireEvent.click(screen.getByRole("combobox", { name: "Task model" }))
    const field = await screen.findByRole("combobox", { name: "Model ID" })
    expect(field).not.toHaveFocus()
    expect(screen.getByText("Switch model temporarily")).toBeVisible()
    expect(screen.getByRole("option", { name: "base (Follow Profile)", selected: true })).toBeVisible()
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull()

    fireEvent.change(field, { target: { value: "org/model" } })
    expect(screen.getByRole("button", { name: "Apply" })).toBeEnabled()
    view.rerender(controls("zh-CN"))
    expect(screen.getByText("临时模型切换")).toBeVisible()
    expect(field).toHaveValue("org/model")
    expect(screen.getByRole("button", { name: "应用" })).toBeEnabled()
    fireEvent.change(field, { target: { value: "" } })
    expect(screen.queryByRole("button", { name: "应用" })).toBeNull()
    expect(screen.getByRole("option", { name: "base（跟随 Profile）", selected: true })).toBeVisible()
    view.rerender(controls("en"))
    expect(screen.getByText("Switch model temporarily")).toBeVisible()
    expect(fixture.save).not.toHaveBeenCalled()
})

it.each(["draft", "task"])("shares the OpenAI editor's exact read-only list with the %s", async (surface) => {
    fixture.provider = "openai"
    fixture.taskId = surface === "task" ? "active-task" : ""
    const ids = ["gpt-6.2-sol", "gpt-6.3-astra", "base", "vendor/private"]
    fixture.read.mockResolvedValue(catalog("p", ids))
    const profile = ApiProfile.create({ provider: "openai", id: "p", enabled: true, modelId: "base" })
    render(
        <>
            <OpenAIProvider onUpdate={vi.fn()} profile={profile} showModelOptions />
            {fixture.taskId ? controls("en") : draftControls("en")}
        </>,
    )
    fireEvent.focus(screen.getByLabelText("Model"))
    const editor = await screen.findByRole("listbox")
    await waitFor(() => expect(within(editor).getAllByRole("option")).toHaveLength(ids.length))
    const suggestions = within(editor).getAllByRole("option")
    expect(suggestions.map((item) => item.textContent?.replace(/New$/, ""))).toEqual(ids)
    fireEvent.keyDown(screen.getByLabelText("Model"), { key: "Escape" })
    const trigger = screen.getByRole("combobox", { name: "Task model" })
    fireEvent.click(trigger)
    const shown = () => {
        const menu = screen.getByRole("dialog", { name: "Switch model temporarily" })
        return within(menu)
            .getAllByRole("option")
            .map((item) => item.textContent)
    }
    expect(shown()).toEqual(["base (Follow Profile)", ...ids])
    const input = screen.getByRole("combobox", { name: "Model ID" })
    fireEvent.change(input, { target: { value: "gpt" } })
    expect(shown()).toEqual(ids.slice(0, 2))
    fireEvent.keyDown(input, { key: "Escape" })
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull())
    fireEvent.keyDown(trigger, { key: "ArrowDown" })
    expect(shown()).toEqual(["base (Follow Profile)", ...ids])
    expect(fixture.read).toHaveBeenCalledExactlyOnceWith({ profileId: "p" })
    expect(fixture.account).not.toHaveBeenCalled()
    expect(fixture.list).not.toHaveBeenCalled()
    expect(fixture.save).not.toHaveBeenCalled()
})

it("rejects even a valid OpenAI list attributed to another Profile", async () => {
    fixture.provider = "openai"
    fixture.read.mockResolvedValue(catalog("not-p", ["gpt-6.3-astra", "vendor/private"]))
    render(draftControls("en"))
    fireEvent.click(screen.getByRole("combobox", { name: "Task model" }))
    expect(await screen.findByRole("alert")).toBeVisible()
    expect(screen.getAllByRole("option").map((item) => item.textContent)).toEqual(["base (Follow Profile)"])
    expect(fixture.list).not.toHaveBeenCalled()
})

it("uses only the current gateway listing even when an earlier mode's lookup finishes last", async () => {
    fixture.provider = "openai"
    fixture.separateProfiles = true
    let finish!: (result: AvailableModelsResponse) => void
    fixture.read.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    fixture.read.mockResolvedValueOnce(catalog("p-act", ["act-base", "act-remote"]))
    const view = render(draftControls("en"))
    expect(fixture.read).toHaveBeenCalledWith({ profileId: "p-plan" })
    fireEvent.click(screen.getByRole("combobox", { name: "Task model" }))
    expect(screen.getByRole("button", { name: "Refresh models" })).toHaveAttribute("aria-busy", "false")
    fixture.mode = "act"
    view.rerender(draftControls("en"))
    expect(fixture.read).toHaveBeenNthCalledWith(2, { profileId: "p-act" })
    fireEvent.click(screen.getByRole("combobox", { name: "Task model" }))
    expect(await screen.findByRole("option", { name: "act-remote" })).toBeVisible()
    await act(async () => finish(catalog("p-plan", ["plan-remote"])))
    expect(screen.getAllByRole("option").map((item) => item.textContent)).toEqual([
        "act-base (Follow Profile)",
        "act-base",
        "act-remote",
    ])
    expect(fixture.list).not.toHaveBeenCalled()
})

it("does not probe gateway edits from hidden chat or a locked task", async () => {
    fixture.taskId = "locked-task"
    fixture.provider = "openai"
    fixture.locked = true
    fixture.read.mockResolvedValue(catalog("p", ["gateway-model"]))
    const view = render(controls("en"))
    expect(screen.getByRole("combobox", { name: "Task model" })).toBeDisabled()
    fixture.locked = false
    fixture.showSettings = true
    view.rerender(controls("en"))
    fixture.baseUrl = "https://edited.invalid/v1"
    await act(async () => view.rerender(controls("en")))
    fixture.showSettings = false
    view.rerender(controls("en"))
    fireEvent.click(screen.getByRole("combobox", { name: "Task model" }))
    expect(screen.getByRole("option", { name: "gateway-model" })).toBeVisible()
    expect(fixture.read).toHaveBeenCalledExactlyOnceWith({ profileId: "p" })
    expect(fixture.list).not.toHaveBeenCalled()
})

it("refreshes only the saved plan on demand and never overwrites an unfinished ID", async () => {
    fixture.taskId = "refresh-task"
    fixture.mode = "act"
    fixture.provider = "opencode"
    let finish!: (result: { values: string[] }) => void
    fixture.read.mockResolvedValueOnce(catalog("p", ["base", "vendor/cached"]))
    fixture.list.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    render(controls("en"))
    fireEvent.click(screen.getByRole("combobox", { name: "Task model" }))
    const field = await screen.findByRole("combobox", { name: "Model ID" })
    const refresh = screen.getByRole("button", { name: "Refresh models" })
    expect(await screen.findByRole("option", { name: "vendor/cached" })).toBeVisible()
    expect(fixture.list).not.toHaveBeenCalled()
    field.focus()
    fireEvent.change(field, { target: { value: "vendor" } })
    fireEvent.click(refresh)
    expect(fixture.list).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ profileId: "p", forceRefresh: true, providerId: "", apiKey: "", baseUrl: "" }),
    )
    expect(refresh).toBeDisabled()
    expect(screen.getByRole("option", { name: "vendor/cached" })).toBeVisible()
    fireEvent.change(field, { target: { value: "vendor/" } })
    fixture.read.mockResolvedValueOnce(catalog("p", ["vendor/new"]))
    finish({ values: ["not-the-read-result"] })
    const result = await screen.findByRole("option", { name: "vendor/new" })
    expect(field).toHaveFocus()
    expect(field).toHaveValue("vendor/")
    expect(fixture.save).not.toHaveBeenCalled()
    fixture.list.mockRejectedValueOnce(new Error("offline"))
    fireEvent.click(refresh)
    expect(await screen.findByRole("alert")).toBeVisible()
    expect(refresh).toBeEnabled()
    expect(refresh).toHaveAttribute("aria-busy", "false")
    expect(field).toHaveValue("vendor/")
    expect(result).toBeVisible()
    fireEvent.click(result)
    await waitFor(() =>
        expect(fixture.save.mock.calls[0]?.[0]).toMatchObject({
            taskId: "refresh-task",
            settings: { actModeModelOverride: "vendor/new" },
        }),
    )
})

it("keeps a rejected custom ID for retry without a second catalog option and resets across modes", async () => {
    fixture.taskId = "custom-task"
    fixture.single = true
    fixture.save.mockRejectedValueOnce(new Error("not saved"))
    const view = render(controls("en"))
    const trigger = screen.getByRole("combobox", { name: "Task model" })
    fireEvent.click(trigger)
    const field = await screen.findByRole("combobox", { name: "Model ID" })
    fireEvent.change(field, { target: { value: "   " } })
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull()
    fireEvent.keyDown(field, { key: "Enter" })
    expect(fixture.save).not.toHaveBeenCalled()
    const custom = "org/model:preview"
    fireEvent.change(field, { target: { value: custom } })
    fireEvent.keyDown(field, { key: "Enter" })
    expect(await screen.findByRole("alert")).toBeVisible()
    expect(field).toHaveValue(custom)
    expect(trigger).toHaveTextContent("base")
    fireEvent.click(screen.getByRole("button", { name: "Apply" }))
    await waitFor(() => expect(trigger).toHaveTextContent(custom))
    expect(fixture.save.mock.calls.at(-1)?.[0]).toMatchObject({
        taskId: "custom-task",
        settings: { planModeModelOverride: custom },
    })
    expect(fixture.save.mock.calls.at(-1)?.[0].settings.actModeModelOverride).toBeUndefined()
    fixture.override = custom
    fixture.mode = "act"
    view.rerender(controls("en"))
    expect(screen.getByRole("combobox", { name: "Task model" })).toHaveTextContent("base")
    fixture.mode = "plan"
    view.rerender(controls("en"))
    expect(screen.getByRole("combobox", { name: "Task model" })).toHaveTextContent(custom)
})

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeAll, beforeEach, expect, it, vi } from "vitest"
import { TaskDraftRuntimeProvider } from "@/context/TaskDraftRuntimeContext"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { ChatInputRuntimeControls } from "./ChatInputRuntimeControls"

const fixture = vi.hoisted(() => ({
    taskId: "",
    override: "",
    locked: false,
    mode: "plan",
    provider: "deepseek",
    single: false,
    separateProfiles: false,
    list: vi.fn(),
    save: vi.fn(),
}))
vi.mock("@/context/ExtensionStateContext", () => ({
    useExtensionState: () => ({
        taskViewState: fixture.taskId ? { taskId: fixture.taskId } : undefined,
        apiConfiguration: {
            planModeProfileId: fixture.separateProfiles ? "p-plan" : "p",
            actModeProfileId: fixture.separateProfiles ? "p-act" : "p",
            planModeModelOverride: fixture.override || undefined,
        },
        mode: fixture.mode,
        taskLockStatus: { isLocked: fixture.locked },
    }),
}))
vi.mock("@/components/settings/providers/useApiProfiles", () => {
    const profile = (id: string, modelId: string) => ({
        id,
        enabled: true,
        provider: fixture.provider,
        modelId,
        baseUrl: "https://bound.invalid",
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
vi.mock("@/components/settings/providers/useProviderModels", () => ({
    useProviderModels: () => ({
        models: {
            base: { id: "base", capabilities: { supportsReasoning: false } },
            ...(!fixture.single && {
                other: { id: "other", capabilities: { thinking: { supported: true, mode: "effort", effortLevels: ["high"] } } },
            }),
        },
        defaultModelId: "base",
    }),
}))
vi.mock("@/services/grpc-client", () => ({
    StateServiceClient: { updateTaskSettings: fixture.save },
    ModelsServiceClient: { refreshProviderModels: fixture.list },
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
        single: false,
        mode: "plan",
        provider: "deepseek",
        separateProfiles: false,
    })
    fixture.save.mockReset().mockResolvedValue({})
    fixture.list.mockReset()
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

it("refreshes only the bound plan on demand and never overwrites an unfinished ID", async () => {
    fixture.taskId = "refresh-task"
    fixture.mode = "act"
    fixture.provider = "opencode"
    fixture.single = true
    let finish!: (result: { values: string[] }) => void
    fixture.list.mockReturnValueOnce(
        new Promise((resolve) => {
            finish = resolve
        }),
    )
    render(controls("en"))
    fireEvent.click(screen.getByRole("combobox", { name: "Task model" }))
    const field = await screen.findByRole("combobox", { name: "Model ID" })
    const refresh = screen.getByRole("button", { name: "Refresh models" })
    expect(fixture.list).not.toHaveBeenCalled()
    fireEvent.change(field, { target: { value: "vendor" } })
    fireEvent.click(refresh)
    await waitFor(() =>
        expect(fixture.list).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                providerId: "opencode-go",
                profileId: "p",
                baseUrl: "https://bound.invalid",
                forceRefresh: true,
            }),
        ),
    )
    expect(refresh).toBeDisabled()
    fireEvent.change(field, { target: { value: "vendor/" } })
    finish({ values: ["vendor/new"] })
    const result = await screen.findByRole("option", { name: "vendor/new" })
    expect(field).toHaveValue("vendor/")
    expect(fixture.save).not.toHaveBeenCalled()
    fixture.list.mockRejectedValueOnce(new Error("offline"))
    fireEvent.click(refresh)
    expect(await screen.findByRole("alert")).toBeVisible()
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

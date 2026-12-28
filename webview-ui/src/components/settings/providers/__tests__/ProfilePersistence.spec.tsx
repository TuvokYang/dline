import { xaiDefaultModelId, xaiModels } from "@shared/api"
import {
    ApiProfile,
    type ApiProfilesResponse,
    type ImageGenerationProfile,
    ImageGenerationSource,
    type UpdateApiProfilesRequest,
} from "@shared/proto/dline/profile"
import { BaseProviderConfig } from "@shared/proto/dline/provider/common"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import ApiProfileCard from "../ProviderProfileCard"
import ApiProfileEditor from "../ProviderProfileEditor"
import { flushPendingApiProfileWrites, useApiProfiles } from "../useApiProfiles"

const rpc = vi.hoisted(() => ({
    get: vi.fn(),
    update: vi.fn(),
    settings: vi.fn(),
    read: vi.fn(),
    list: vi.fn(async (): Promise<{ values: string[] }> => ({ values: [] })),
}))
vi.mock("../ProviderUsage", () => ({ ProviderUsage: () => null }))
vi.mock("@/services/grpc-client", () => ({
    FileServiceClient: { getApiProfiles: rpc.get, updateApiProfiles: rpc.update },
    ModelsServiceClient: {
        getAvailableModels: ({ profileId }: { profileId: string }) => {
            rpc.read(profileId)
            if (profileId === "ordered") {
                const models = [{ id: "zeta" }, { id: "10" }, { id: "2" }]
                return Promise.resolve({ providers: [{ provider: "groq", models }], status: { profileId } })
            }
            if (profileId === "manual-openai") {
                const models = [{ id: "deployment", capabilities: { contextWindow: 32000, maxTokens: 4096 } }]
                return Promise.resolve({
                    providers: [{ provider: "openai", models, defaultModelId: "deployment" }],
                    status: { profileId, listedIds: ["deployment"] },
                })
            }
            const provider = profileId === "sample" ? "opencode-go" : "xai"
            const models = provider === "xai" ? [...Object.values(xaiModels), { id: "listed-only" }] : [{ id: "go-model" }]
            return Promise.resolve({
                providers: [{ provider, models, defaultModelId: provider === "xai" ? xaiDefaultModelId : "go-model" }],
                status: { profileId, listedIds: ["listed-only"] },
            })
        },
        refreshProviderModels: rpc.list,
    },
    StateServiceClient: { updateSettings: rpc.settings },
}))

function ProfileSettings() {
    const { profiles, setProfileUse, updateProfile, reloadProfiles, saveError } = useApiProfiles()
    const profile = profiles[0]
    if (!profile) return null
    return (
        <>
            <button onClick={() => void reloadProfiles()} type="button">
                Reload profiles
            </button>
            <button onClick={() => updateProfile(profile.id, { name: "Renamed profile" })} type="button">
                Rename profile
            </button>
            {saveError && <p role="alert">{saveError.message}</p>}
            <ApiProfileCard
                currentMode="act"
                editMode={false}
                imageGenerationEnabled={false}
                imageProfiles={[]}
                isExpanded
                onDelete={() => undefined}
                onSetUse={(use, checked) => setProfileUse(profile.id, use, checked)}
                onToggleExpand={() => undefined}
                onUpdate={(updates) => updateProfile(profile.id, updates)}
                profile={profile}
                providerOptions={[]}
            />
        </>
    )
}

function deferred<T>() {
    let resolve!: (result: T) => void
    let reject!: (error: Error) => void
    const promise = new Promise<T>((done, fail) => {
        resolve = done
        reject = fail
    })
    return { promise, resolve, reject }
}

it("checks the correct catalog when opening a Profile, not while typing connection edits", async () => {
    rpc.list.mockClear()
    const editor = (mode: number, baseUrl = "") => (
        <ApiProfileEditor
            onUpdateProfile={vi.fn()}
            profile={ApiProfile.create({ id: "sample", provider: "opencode", opencode: { mode }, baseUrl })}
        />
    )
    const view = render(editor(2))
    await waitFor(() => expect(screen.getByText("go-model")).toBeInTheDocument())
    expect(rpc.read).toHaveBeenCalledExactlyOnceWith("sample")
    const model = screen.getByLabelText("Model")
    await act(async () => {
        fireEvent.pointerDown(model)
        fireEvent.focus(model)
        fireEvent.keyDown(model, { key: "ArrowDown" })
    })
    expect(rpc.list).not.toHaveBeenCalled()
    view.rerender(editor(2, "https://example.invalid"))
    view.rerender(editor(1))
    await waitFor(() => expect(screen.queryByText("go-model")).toBeNull())
    view.unmount()
    render(editor(2))
    await waitFor(() => expect(screen.getByText("go-model")).toBeInTheDocument())
    expect(rpc.list).not.toHaveBeenCalled()
})

it("opens the current listing without discovery and keeps it usable through a failed refresh", async () => {
    rpc.list.mockReset()
    const profile = ApiProfile.create({ id: "picker", provider: "xai", apiKey: "key", modelId: "grok-4.7" })
    render(<ApiProfileEditor onUpdateProfile={vi.fn()} profile={profile} />)
    const model = await screen.findByLabelText("Model")
    const listed = () => screen.getByRole("option", { name: /listed-only/ })
    fireEvent.focus(model)
    await waitFor(() => expect(listed()).toBeVisible())
    fireEvent.keyDown(model, { key: "Escape" })
    fireEvent.keyDown(model, { key: "ArrowDown" })
    expect(listed()).toBeVisible()
    expect(screen.getByRole("option", { name: "grok-4.7" })).toBeVisible()
    Object.assign(model, { value: "listed-only" })
    fireEvent.input(model)
    await act(async () => {
        fireEvent.click(model)
    })
    expect(rpc.list).not.toHaveBeenCalled()
    expect(listed()).toBeVisible()
    expect(screen.queryByRole("option", { name: "grok-4.7" })).toBeNull()

    const pending = deferred<{ values: string[] }>()
    rpc.list.mockReturnValueOnce(pending.promise)
    fireEvent.click(screen.getByRole("button", { name: "Refresh models" }))
    await waitFor(() => expect(rpc.list).toHaveBeenLastCalledWith(expect.objectContaining({ forceRefresh: true })))
    fireEvent.click(model)
    expect(listed()).toBeVisible()
    pending.reject(new Error("offline"))
    await screen.findByText(/Could not refresh models/)
    expect(listed()).toBeVisible()
    expect(rpc.list).toHaveBeenCalledTimes(1)
})

it("preserves numeric model IDs in the host's order in an ordinary selector", async () => {
    const profile = ApiProfile.create({ id: "ordered", provider: "groq", modelId: "zeta" })
    rpc.list.mockClear()
    render(<ApiProfileEditor onUpdateProfile={vi.fn()} profile={profile} />)
    const model = await screen.findByLabelText("Model")
    await waitFor(() => {
        const ids = Array.from(model.querySelectorAll("vscode-option"), (row) => row.textContent).filter(Boolean)
        expect(ids.slice(-3)).toEqual(["zeta", "10", "2"])
    })
    expect(rpc.list).not.toHaveBeenCalled()
})

it("completes a custom ID from an exact declaration without switching to list mode or discovering", async () => {
    rpc.list.mockClear()
    const update = vi.fn()
    const editor = (modelId: string) => (
        <ApiProfileEditor
            onUpdateProfile={update}
            profile={ApiProfile.create({
                id: "manual-openai",
                provider: "openai",
                baseUrl: "https://models.invalid/v1",
                modelId,
                openai: { customModelEnabled: true, capabilities: { maxTokens: 2048 } },
            })}
        />
    )
    const expand = () => {
        const details = screen.getByRole("button", { name: "Capability Configuration" })
        if (details.getAttribute("aria-expanded") !== "true") fireEvent.click(details)
    }
    const view = render(editor("deployment"))
    expand()
    const value = (name: string) => (screen.getByLabelText(name) as HTMLInputElement).value
    await waitFor(() => expect(value("Context Window Size")).toBe("32000"))
    expect(value("Max Output Tokens")).toBe("2048")
    view.rerender(editor("gpt-6.3-astra"))
    expand()
    await waitFor(() => expect(value("Context Window Size")).toBe("1050000"))
    expect(value("Max Output Tokens")).toBe("2048")
    expect(value("Model ID")).toBe("gpt-6.3-astra")
    view.rerender(editor("deployment-extra"))
    expand()
    await waitFor(() => expect(value("Model ID")).toBe("deployment-extra"))
    expect(value("Context Window Size")).not.toBe("32000")
    expect(value("Context Window Size")).not.toBe("1050000")
    expect(update).not.toHaveBeenCalled()
    expect(rpc.list).not.toHaveBeenCalled()
})

describe("Image generation in provider capabilities", () => {
    const profile = ApiProfile.create({ id: "images", provider: "openai", modelId: "example" })
    const view = (
        next: ApiProfile,
        imageProfiles?: readonly ImageGenerationProfile[],
        onUpdateProfile: (updates: Partial<ApiProfile>) => void = vi.fn(),
    ) => <ApiProfileEditor imageProfiles={imageProfiles} onUpdateProfile={onUpdateProfile} profile={next} />
    function openCapabilities() {
        fireEvent.click(screen.getByRole("button", { name: "Capability Configuration" }))
        return screen.getByRole("switch", { name: "Enable Image Generation" })
    }

    it("toggles image generation on the Profile's own source without writing the global setting", () => {
        const onUpdateProfile = vi.fn()
        rpc.settings.mockReset()
        const { rerender } = render(view(profile, [], onUpdateProfile))
        const control = openCapabilities()
        expect(control).not.toBeChecked()
        expect(screen.queryByRole("combobox", { name: "Image source" })).toBeNull()
        fireEvent.click(control)
        expect(onUpdateProfile).toHaveBeenCalledWith(
            expect.objectContaining({ imageSource: ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_API }),
        )
        const [updates] = onUpdateProfile.mock.calls[0] as [Partial<ApiProfile>]
        rerender(view({ ...profile, ...updates }, [], onUpdateProfile))
        expect(control).toBeChecked()
        expect(screen.getByRole("combobox", { name: "Image source" })).toBeVisible()
        fireEvent.click(control)
        expect(onUpdateProfile).toHaveBeenLastCalledWith(
            expect.objectContaining({
                imageSource: ImageGenerationSource.IMAGE_GENERATION_SOURCE_UNSPECIFIED,
                imageProfileId: undefined,
                imageModelId: undefined,
            }),
        )
        expect(rpc.settings).not.toHaveBeenCalled()
    })

    it("hides image generation controls while the global feature is off", () => {
        render(view(profile))
        fireEvent.click(screen.getByRole("button", { name: "Capability Configuration" }))
        expect(screen.queryByRole("switch", { name: "Enable Image Generation" })).toBeNull()
        expect(screen.queryByRole("combobox", { name: "Image source" })).toBeNull()
    })

    it("disables the switch when the Profile has no available image source", () => {
        const deepseek = ApiProfile.create({ id: "no-image", provider: "deepseek", modelId: "deepseek-flash" })
        render(view(deepseek, []))
        fireEvent.click(screen.getByRole("button", { name: "Capability Configuration" }))
        const control = screen.getByRole("switch", { name: "Enable Image Generation" })
        expect(control).not.toBeChecked()
        expect(control).toBeDisabled()
    })
})

describe("Profile settings persistence", () => {
    it("keeps the latest checkbox intent through a late read, saving and reloading", async () => {
        const stale = ApiProfile.create({ id: "voice", name: "Voice example", usedFor: ["act"], enabled: true })
        const lateRead = deferred<ApiProfilesResponse>()
        const firstWrite = deferred<void>()
        let saved = stale
        rpc.get.mockResolvedValueOnce({ profiles: [stale] }).mockReturnValueOnce(lateRead.promise)
        rpc.get.mockImplementation(async () => ({ profiles: [saved] }))
        rpc.update
            .mockImplementationOnce(async (request: UpdateApiProfilesRequest) => {
                await firstWrite.promise
                const added = request.mutation?.update?.addUses ?? []
                saved = { ...saved, usedFor: [...new Set([...saved.usedFor, ...added])] }
            })
            .mockImplementation(async (request: UpdateApiProfilesRequest) => {
                const removed = request.mutation?.update?.removeUses ?? []
                saved = { ...saved, usedFor: saved.usedFor.filter((use) => !removed.includes(use)) }
            })
        render(<ProfileSettings />)
        const speech = (await screen.findByRole("checkbox", { name: "Voice input" })) as HTMLInputElement
        expect(speech.checked).toBe(false)
        fireEvent.click(screen.getByRole("button", { name: "Reload profiles" }))
        fireEvent.click(speech)
        expect(speech.checked).toBe(true)
        await waitFor(() => expect(rpc.update).toHaveBeenCalledTimes(1))
        await act(async () => lateRead.resolve({ profiles: [stale] }))
        expect(speech.checked).toBe(true)
        await act(async () => {
            firstWrite.resolve(undefined)
            await flushPendingApiProfileWrites()
        })
        await waitFor(() => expect(rpc.get).toHaveBeenCalledTimes(3))
        expect(speech.checked).toBe(true)
        expect(saved.usedFor).toEqual(["act", "speech"])
        fireEvent.click(speech)
        expect(speech.checked).toBe(false)
        await act(async () => {
            await flushPendingApiProfileWrites()
        })
        fireEvent.click(screen.getByRole("button", { name: "Reload profiles" }))
        await waitFor(() => expect(rpc.get).toHaveBeenCalledTimes(4))
        expect(speech.checked).toBe(false)
        expect(saved.usedFor).toEqual(["act"])

        rpc.update.mockRejectedValueOnce(new Error("Voice change was not saved"))
        rpc.update.mockImplementationOnce(async (request: UpdateApiProfilesRequest) => {
            if (request.mutation?.update?.fields.includes("name")) saved = { ...saved, name: request.profiles[0].name }
        })
        fireEvent.click(speech)
        expect(speech.checked).toBe(true)
        fireEvent.click(screen.getByRole("button", { name: "Rename profile" }))
        await act(async () => {
            await flushPendingApiProfileWrites()
        })
        await waitFor(() => expect(speech.checked).toBe(false))
        expect(screen.getByRole("alert").textContent).toBe("Voice change was not saved")
        expect(saved).toMatchObject({ name: "Renamed profile", usedFor: ["act"] })
    })
})

describe("xAI provider configuration", () => {
    it("reads saved model declarations and exposes context window and thinking controls without discovery", async () => {
        rpc.list.mockClear()
        const onUpdateProfile = vi.fn()
        const profile = ApiProfile.create({
            id: "xai-profile",
            provider: "xai",
            apiKey: "xai-key",
            modelId: "grok-4.7",
            xai: BaseProviderConfig.create(),
        })

        render(<ApiProfileEditor onUpdateProfile={onUpdateProfile} profile={profile} />)

        expect(rpc.read).toHaveBeenCalledWith("xai-profile")
        expect(rpc.list).not.toHaveBeenCalled()

        // Flagship grok-4.7 renders ThinkingControl with required thinking (checkbox disabled) and effort selector
        const enableThinking = await screen.findByLabelText("Enable Thinking")
        expect(enableThinking).toBeDisabled()
        expect(screen.getByRole("combobox", { name: "Reasoning Effort" })).toBeVisible()

        // Capability Configuration exposes Context Window Size and Max Output Tokens inputs
        fireEvent.click(screen.getByRole("button", { name: "Capability Configuration" }))
        const contextWindow = screen.getByLabelText("Context Window Size") as HTMLInputElement
        const maxTokens = screen.getByLabelText("Max Output Tokens") as HTMLInputElement
        expect(contextWindow.value).toBe("500000")
        expect(maxTokens.value).toBe("128000")

        contextWindow.value = "256000"
        fireEvent.input(contextWindow)
        await waitFor(() =>
            expect(onUpdateProfile).toHaveBeenCalledWith(
                expect.objectContaining({
                    xai: expect.objectContaining({
                        capabilities: expect.objectContaining({ contextWindow: 256_000 }),
                    }),
                }),
            ),
        )
    })

    it("allows toggling thinking off on grok-4.3", async () => {
        const onUpdateProfile = vi.fn()
        const profile = ApiProfile.create({
            id: "xai-43",
            provider: "xai",
            apiKey: "xai-key",
            modelId: "grok-4.3",
            xai: BaseProviderConfig.create(),
        })

        render(<ApiProfileEditor onUpdateProfile={onUpdateProfile} profile={profile} />)

        const enableThinking = await screen.findByLabelText("Enable Thinking")
        expect(enableThinking).not.toBeDisabled()
        fireEvent.click(enableThinking)

        expect(onUpdateProfile).toHaveBeenCalledWith(
            expect.objectContaining({
                xai: expect.objectContaining({
                    reasoning: expect.objectContaining({ enableThinking: false }),
                }),
            }),
        )
    })
})

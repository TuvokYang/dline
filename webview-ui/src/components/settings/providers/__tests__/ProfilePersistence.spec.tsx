import { ApiProfile, type ApiProfilesResponse, type UpdateApiProfilesRequest } from "@shared/proto/dline/profile"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { flushPendingSettingsRequests } from "../../utils/settingsHandlers"
import ApiProfileCard from "../ProviderProfileCard"
import ApiProfileEditor from "../ProviderProfileEditor"
import { flushPendingApiProfileWrites, useApiProfiles } from "../useApiProfiles"

const rpc = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn(), settings: vi.fn(), list: vi.fn(async () => ({ values: [] })) }))
vi.mock("../ProviderUsage", () => ({ ProviderUsage: () => null }))
vi.mock("@/services/grpc-client", () => ({
    FileServiceClient: { getApiProfiles: rpc.get, updateApiProfiles: rpc.update },
    ModelsServiceClient: { getAvailableModels: async () => ({ providers: [] }), refreshProviderModels: rpc.list },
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
    const promise = new Promise<T>((done) => {
        resolve = done
    })
    return { promise, resolve }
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
    await waitFor(() =>
        expect(rpc.list).toHaveBeenCalledWith(expect.objectContaining({ providerId: "opencode-go", forceRefresh: false })),
    )
    view.rerender(editor(2, "https://example.invalid"))
    view.rerender(editor(1))
    await waitFor(() => expect(rpc.list).toHaveBeenCalledWith(expect.objectContaining({ providerId: "opencode-console" })))
    expect(rpc.list).toHaveBeenCalledTimes(2)
    view.unmount()
    render(editor(2))
    await waitFor(() => expect(rpc.list).toHaveBeenCalledTimes(3))
})

describe("Image generation in provider capabilities", () => {
    const profile = ApiProfile.create({ id: "images", provider: "openai", modelId: "example" })
    const view = (enabled: boolean) => (
        <ApiProfileEditor imageProfiles={enabled ? [] : undefined} onUpdateProfile={vi.fn()} profile={profile} />
    )
    function openCapabilities() {
        fireEvent.click(screen.getByRole("button", { name: "Capability Configuration" }))
        return screen.getByRole("switch", { name: "Enable Image Generation" })
    }

    it("keeps the switch and source stable when the save and the settings echo arrive in either order", async () => {
        const enable = deferred<void>()
        const disable = deferred<void>()
        rpc.settings.mockReset().mockReturnValueOnce(enable.promise).mockReturnValueOnce(disable.promise)
        const { rerender } = render(view(false))
        const control = openCapabilities()
        expect(control).not.toBeChecked()
        fireEvent.click(control)
        expect(control).toBeChecked()
        expect(control).toBeDisabled()
        await act(async () => {
            enable.resolve(undefined)
            await flushPendingSettingsRequests()
        })
        rerender(view(false))
        expect(control).toBeChecked()
        expect(screen.queryByRole("combobox", { name: "Image source" })).toBeNull()
        rerender(view(true))
        expect(screen.getByRole("combobox", { name: "Image source" })).toBeVisible()
        expect(control).toBeEnabled()
        fireEvent.click(control)
        expect(control).not.toBeChecked()
        expect(screen.queryByRole("combobox", { name: "Image source" })).toBeNull()
        rerender(view(false))
        expect(control).toBeDisabled()
        await act(async () => {
            disable.resolve(undefined)
            await flushPendingSettingsRequests()
        })
        expect(control).toBeEnabled()
        expect(control).not.toBeChecked()
        expect(rpc.settings.mock.calls.map(([patch]) => patch.imageGenerationEnabled)).toEqual([true, false])
        rerender(view(true))
        expect(control).toBeChecked()
    })

    it("ignores a delayed enable notification while saving a reversal", async () => {
        const disable = deferred<void>()
        rpc.settings.mockReset().mockResolvedValueOnce({}).mockReturnValueOnce(disable.promise)
        const { rerender } = render(view(false))
        const control = openCapabilities()
        fireEvent.click(control)
        await act(async () => flushPendingSettingsRequests())
        expect(control).toBeEnabled()
        fireEvent.click(control)
        rerender(view(true))
        expect(control).not.toBeChecked()
        expect(screen.queryByRole("combobox", { name: "Image source" })).toBeNull()
        await act(async () => {
            disable.resolve(undefined)
            await flushPendingSettingsRequests()
        })
        expect(control).not.toBeChecked()
        rerender(view(false))
        expect(control).not.toBeChecked()
        expect(rpc.settings.mock.calls.map(([patch]) => patch.imageGenerationEnabled)).toEqual([true, false])
    })

    it("restores the confirmed source on failure and uses the retried setting after reload", async () => {
        let saved = true
        rpc.settings.mockReset().mockRejectedValueOnce(new Error("Save failed"))
        rpc.settings.mockImplementationOnce(async ({ imageGenerationEnabled }) => {
            saved = imageGenerationEnabled
        })
        const { rerender, unmount } = render(view(saved))
        const control = openCapabilities()
        fireEvent.click(control)
        await screen.findByRole("alert")
        expect(control).toBeChecked()
        expect(control).toBeEnabled()
        expect(screen.getByRole("combobox", { name: "Image source" })).toBeVisible()
        fireEvent.click(control)
        await act(async () => flushPendingSettingsRequests())
        expect(screen.queryByRole("alert")).toBeNull()
        expect(control).not.toBeChecked()
        expect(screen.queryByRole("combobox", { name: "Image source" })).toBeNull()
        expect(saved).toBe(false)
        rerender(view(saved))
        unmount()
        render(view(saved))
        expect(openCapabilities()).not.toBeChecked()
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

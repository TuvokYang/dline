import { ApiProfile, type ApiProfilesResponse, type UpdateApiProfilesRequest } from "@shared/proto/dline/profile"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import ApiProfileCard from "../ProviderProfileCard"
import { flushPendingApiProfileWrites, useApiProfiles } from "../useApiProfiles"

const rpc = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }))
vi.mock("@/services/grpc-client", () => ({
    FileServiceClient: { getApiProfiles: rpc.get, updateApiProfiles: rpc.update },
    StateServiceClient: {},
}))
vi.mock("../useProviderModels", () => ({ useProviderModels: () => undefined }))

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

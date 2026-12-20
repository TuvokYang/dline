import { ShellEnvironmentProfile } from "@shared/proto/dline/file"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import ShellEnvironmentModal from "../ShellEnvironmentModal"

const host = vi.hoisted(() => ({ revision: 0, read: vi.fn(), save: vi.fn() }))
vi.mock("@/context/ExtensionStateContext", () => ({
    useExtensionState: () => ({
        availableTerminalProfiles: [{ id: "default", name: "Default" }],
        defaultTerminalProfile: "default",
        platform: "linux",
        primaryRootIndex: 0,
        workspaceRoots: [{ name: "workspace", path: "/workspace" }],
        capabilityFiles: { shellRevision: host.revision },
    }),
}))
vi.mock("@/services/grpc-client", () => ({
    FileServiceClient: {
        getShellEnvironmentProfile: host.read,
        updateShellEnvironmentProfile: host.save,
        listCondaEnvironments: async () => ({ values: ["base", "dline", "other"] }),
    },
}))

function profile(name: string) {
    const command = `conda activate ${name}`
    return ShellEnvironmentProfile.create({
        workspacePath: "/workspace",
        profile: "default",
        preCommands: [command],
        sourceContent: command,
        exists: true,
    })
}

afterEach(() => {
    cleanup()
    host.read.mockReset()
    host.save.mockReset()
    host.revision = 0
})

it.each([false, true])("reconciles an external shell change during a save (new draft: %s)", async (editAgain) => {
    let acknowledge!: (response: ShellEnvironmentProfile) => void
    host.read.mockResolvedValue(profile("base"))
    const pending = new Promise<ShellEnvironmentProfile>((resolve) => {
        acknowledge = resolve
    })
    host.save.mockReturnValue(pending)
    const panel = render(<ShellEnvironmentModal isActive />)
    fireEvent.click(screen.getByRole("tab", { name: "Commands" }))
    const select = await screen.findByRole("combobox", { name: "Conda environment" })
    await waitFor(() => expect(select).toBeEnabled())
    fireEvent.change(select, { target: { value: "dline" } })
    await waitFor(() => {
        expect(host.save).toHaveBeenCalledWith(expect.objectContaining({ preCommands: ["conda activate dline"] }))
    })
    host.read.mockResolvedValue(profile("other"))
    host.revision++
    await act(async () => panel.rerender(<ShellEnvironmentModal isActive />))
    expect(select).toHaveValue("dline")
    if (editAgain) fireEvent.change(select, { target: { value: "base" } })
    await act(async () => acknowledge(profile("dline")))
    const expected = editAgain ? "base" : "other"
    await waitFor(() => expect(select).toHaveValue(expected))
    expect(screen.getByRole("textbox", { name: "Pre command 1" })).toHaveValue(`conda activate ${expected}`)
})

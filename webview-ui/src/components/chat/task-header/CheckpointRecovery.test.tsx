import { fireEvent, render, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { CheckpointError } from "./CheckpointError"

const start = vi.hoisted(() => vi.fn())
vi.mock("@/services/grpc-client", () => ({ CheckpointsServiceClient: { retryCheckpointInitialization: start } }))

it("reports a refused retry, follows the owning task's pending state and clears on successful recovery", async () => {
    function banner(message?: string, retry?: "running" | "available") {
        return (
            <UiLanguageProvider language="en">
                <CheckpointError
                    checkpointManagerErrorMessage={message}
                    handleCheckpointSettingsClick={vi.fn()}
                    retry={retry}
                    taskId="owner"
                    taskInstanceId="instance"
                />
            </UiLanguageProvider>
        )
    }
    const view = render(banner("Slow scan"))
    expect(screen.queryByRole("button", { name: /Retry/ })).toBeNull()
    view.rerender(banner("Failed", "available"))
    start.mockResolvedValueOnce({ value: false })
    fireEvent.click(screen.getByRole("button", { name: /Retry/ }))
    expect(await screen.findByRole("status")).toBeVisible()
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ taskId: "owner", taskInstanceId: "instance" }))
    start.mockResolvedValueOnce({ value: true })
    fireEvent.click(screen.getByRole("button", { name: /Retry/ }))
    view.rerender(banner("Failed", "running"))
    expect(await screen.findByRole("button", { name: /Retrying/ })).toBeDisabled()
    view.rerender(banner())
    expect(screen.queryByRole("alert")).toBeNull()
})

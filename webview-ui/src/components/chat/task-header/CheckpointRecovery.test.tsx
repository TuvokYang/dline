import { CHECKPOINT_SLOW_START } from "@shared/ExtensionMessage"
import { fireEvent, render, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { CheckpointError } from "./CheckpointError"

const start = vi.hoisted(() => vi.fn())
vi.mock("@/services/grpc-client", () => ({ CheckpointsServiceClient: { retryCheckpointInitialization: start } }))

it("localizes the pending checkpoint notice on language changes and preserves diagnostic details", () => {
    const banner = (language: "en" | "zh-CN", message = CHECKPOINT_SLOW_START) => (
        <UiLanguageProvider language={language}>
            <CheckpointError checkpointManagerErrorMessage={message} handleCheckpointSettingsClick={vi.fn()} />
        </UiLanguageProvider>
    )
    const view = render(banner("en"))
    const english = screen.getByText(/Git/i).textContent
    expect(english).toMatch(/initializ/i)
    view.rerender(banner("zh-CN"))
    expect(screen.getByText(/Git/i)).toHaveTextContent(/检查点.*初始化/)
    expect(screen.queryByRole("button", { name: /重试/ })).toBeNull()
    view.rerender(banner("en"))
    expect(screen.getByText(/Git/i).textContent).toBe(english)
    const diagnostic = "ENOENT: workspace/config.ts"
    view.rerender(banner("zh-CN", diagnostic))
    expect(screen.getByText(diagnostic)).toBeVisible()
})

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

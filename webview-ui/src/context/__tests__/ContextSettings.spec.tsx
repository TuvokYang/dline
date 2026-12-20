import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/services/grpc-client", async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>()
    const noop = () => Promise.resolve({})
    const noopSubscribe = () => () => {}

    function proxyClient(name: string) {
        const base = (actual[name] as Record<string, unknown>) || {}
        return new Proxy(base, {
            get(target, prop) {
                if (typeof prop === "string" && prop in target) return Reflect.get(target, prop)
                if (typeof prop === "string" && prop.startsWith("subscribe")) return vi.fn(noopSubscribe)
                if (typeof prop === "string") return vi.fn(noop)
                return undefined
            },
        })
    }

    return {
        ...actual,
        McpServiceClient: proxyClient("McpServiceClient"),
        ModelsServiceClient: proxyClient("ModelsServiceClient"),
        StateServiceClient: proxyClient("StateServiceClient"),
        TaskServiceClient: proxyClient("TaskServiceClient"),
        UiServiceClient: proxyClient("UiServiceClient"),
    }
})

import { ExtensionStateContextProvider, useExtensionState } from "@/context/ExtensionStateContext"

const CadenceProbe = () => {
    const { environmentResetInterval } = useExtensionState()
    return <output data-testid="cadence">{String(environmentResetInterval)}</output>
}

describe("ExtensionStateContext environment reset cadence", () => {
    it("starts on the declared default turns before the host hydrates the panel", () => {
        render(
            <ExtensionStateContextProvider>
                <CadenceProbe />
            </ExtensionStateContextProvider>,
        )

        expect(screen.getByTestId("cadence").textContent).toBe("0")
    })
})

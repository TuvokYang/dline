import { expect } from "@playwright/test"
import { E2ETestHelper } from "./helpers"

function events(output: string, operation: "ready" | "take"): number[] {
    return [...output.matchAll(new RegExp(`\\[BackgroundPool\\] operation=${operation} pid=(\\d+) ready=\\d+`, "g"))].map(
        (match) => Number(match[1]),
    )
}

async function waitForReady(userDataDir: string, count: number): Promise<string> {
    let output = ""
    await expect
        .poll(
            async () => {
                output = await E2ETestHelper.readDlineOutput(userDataDir)
                return events(output, "ready").length
            },
            { timeout: 15_000 },
        )
        .toBe(count)
    return output
}

export async function expectStandby(userDataDir: string): Promise<number[]> {
    const initial = events(await waitForReady(userDataDir, 3), "ready")
    expect(new Set(initial).size).toBe(3)
    expect(events(await E2ETestHelper.readDlineOutput(userDataDir), "take")).toEqual([])
    return initial
}

export async function expectRefill(userDataDir: string, initial: number[]): Promise<number> {
    const output = await waitForReady(userDataDir, 4)
    const taken = events(output, "take")
    expect(taken).toHaveLength(1)
    expect(initial).toContain(taken[0])
    expect(initial).not.toContain(events(output, "ready")[3])
    return taken[0]
}

import type { McpDisplayMode } from "@shared/McpDisplayMode"
import { createContext, type ReactNode, useContext, useMemo, useState } from "react"

// Auto is a presentation choice, not a fourth persisted protocol value.
export type ResponseMode = McpDisplayMode | "auto"

interface Choices {
    opening?: string
    modes: ReadonlyMap<number, McpDisplayMode>
}

interface ModeContext {
    modes?: Choices["modes"]
    select: (row: number, mode: ResponseMode) => void
}

const Modes = createContext<ModeContext | undefined>(undefined)

/** Keep just the overrides across row virtualization, folds and tab switches in this opening. */
export function McpResponseModes({ opening, children }: { opening?: string; children: ReactNode }) {
    const [choices, setChoices] = useState<Choices>()
    const value = useMemo<ModeContext>(
        () => ({
            modes: choices?.opening === opening ? choices?.modes : undefined,
            select(row, mode) {
                setChoices((previous) => {
                    const modes = new Map(previous?.opening === opening ? previous?.modes : undefined)
                    if (mode === "auto") modes.delete(row)
                    else modes.set(row, mode)
                    return { opening, modes }
                })
            },
        }),
        [choices, opening],
    )
    return <Modes.Provider value={value}>{children}</Modes.Provider>
}

export function useResponseMode(row?: number) {
    const context = useContext(Modes)
    const [local, setLocal] = useState<ResponseMode>("auto")
    if (!context || row === undefined) return [local, setLocal] as const
    return [context.modes?.get(row) ?? "auto", (mode: ResponseMode) => context.select(row, mode)] as const
}

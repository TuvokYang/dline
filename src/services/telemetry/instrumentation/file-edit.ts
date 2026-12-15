import { Logger } from "@/shared/services/Logger"
import { recordPerfPhase } from "./duration-recorder"
import { PerfDomain, type PerfPhase } from "./perf-domains"

type EditPhase = Exclude<PerfPhase<PerfDomain.Tool>, "execution">

/** Keep failures in timing data without recording filenames, diagnostics or contents. */
export async function measureEdit<T>(phase: EditPhase, action: () => Promise<T>, taskId?: string): Promise<T> {
    const started = performance.now()
    let completed = false
    try {
        const result = await action()
        completed = true
        return result
    } finally {
        const durationMs = Math.round(performance.now() - started)
        const outcome = completed ? "success" : "failure"
        recordPerfPhase(PerfDomain.Tool, phase, durationMs, { outcome }, { taskId })
        Logger.debug(`[FileEditPerf] phase=${phase} taskId=${taskId ?? "none"} outcome=${outcome} durationMs=${durationMs}`)
    }
}

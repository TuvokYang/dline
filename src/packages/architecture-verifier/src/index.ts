import fs from "node:fs"
import path from "node:path"
import { analyze } from "./analysis.js"
import { type LegacyOptions, legacyError, verifyLegacy } from "./legacy.js"
import { renderTextReport } from "./lib/report.js"
import { readArchitectureMode } from "./lib/ws-model.js"
import { type Stage, stages } from "./model.js"
import { render } from "./report.js"

export interface VerificationRequest {
    workstream: string
    scope?: string
    selfTest?: boolean
    stage?: Stage
    strict?: boolean
}

export interface LegacyReport {
    schemaVersion: 1
    workstream: string | null
    scope: string
    applicable: boolean
    verdict: "conformant" | "incomplete" | "failed" | "not_applicable" | "tooling_error"
    exitCode: 0 | 1 | 2
    coverage: { mode: string; complete: boolean; requiredScopes: string[]; executedScopes: string[]; missingScopes: string[] }
    evidence: {
        selfTest: { status: "passed" | "failed" | "skipped" | "not_run"; message: string | null }
        metrics: { diagramCount: number; taskDiagramCount: number; taskCount: number; astGatedCount: number }
    }
    counts: Record<"tooling" | "blocking" | "warning" | "unverifiable" | "pending" | "notChecked" | "notApplicable", number>
    staleProjections: unknown[]
    findings: {
        severity: string
        attribution: string
        file: string | null
        line: number | null
        rule: string | null
        message: string
    }[]
}

export type VerificationReport = LegacyReport | Awaited<ReturnType<typeof analyze>>

/** Run one check relative to the caller's repository without CLI side effects. */
export async function verify(request: VerificationRequest): Promise<VerificationReport> {
    const options: LegacyOptions = {
        workstream: request.workstream,
        scope: request.scope ?? "all",
        selfTest: request.selfTest ?? true,
    }
    try {
        if (!options.workstream) return legacyError(options, "missing --workstream")
        const file = path.resolve(options.workstream, "spec.md")
        const spec = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""
        const admission = readArchitectureMode(spec)
        if (admission.state === "admitted" && admission.mode === "diagram-driven-v2") {
            const stage = request.stage ?? (options.scope === "workstream" ? "design" : "acceptance")
            if (!stages.includes(stage)) return legacyError(options, `Unknown stage ${stage}`)
            return await analyze({ ...options, stage, strict: request.strict ?? false }, spec)
        }
        if (request.stage || request.strict) return legacyError(options, "Stage gates require diagram-driven-v2")
        return await verifyLegacy(options)
    } catch (error) {
        return legacyError(options, `Verifier crashed: ${error instanceof Error ? error.message : String(error)}`, null, true)
    }
}

const usage =
    "verify --workstream <dir> [--scope all|workstream|task:<id>|box:<id>|refinement:<id>|expanded|cross-task|metrics|code-conformance] [--stage design|refinement|implementation|acceptance] [--strict] [--json] [--no-self-test]"

/** Only the caller decides whether to terminate the process. */
export async function runCli(argv: readonly string[], write: (text: string) => void = console.log): Promise<number> {
    const options: LegacyOptions & VerificationRequest = { workstream: "", scope: "all", selfTest: true }
    let problem: string | undefined
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === "--help" || arg === "-h") {
            write(usage)
            return 0
        }
        if (arg === "--strict") options.strict = true
        else if (arg === "--stage") {
            const value = argv[++i]
            const stage = stages.find((s) => s === value)
            if (!stage) problem = `Unknown stage ${value}`
            else options.stage = stage
        } else if (arg === "--workstream" || arg === "--scope") {
            const value = argv[++i]
            if (!value || value.startsWith("--")) {
                problem = `missing value for ${arg}`
                break
            }
            options[arg === "--scope" ? "scope" : "workstream"] = value
        } else if (arg === "--self-test" || arg === "--no-self-test") options.selfTest = arg === "--self-test"
        else if (arg !== "--json") problem = `unknown argument: ${arg}`
    }
    const result = problem ? legacyError(options, problem) : await verify(options)
    write(
        argv.includes("--json")
            ? JSON.stringify(result, null, 2)
            : result.schemaVersion === 2
              ? render(result)
              : renderTextReport({
                    findings: result.findings,
                    summary: { ...result, ...result.evidence.metrics },
                }),
    )
    return result.exitCode
}

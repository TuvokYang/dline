import type { inspect } from "./facts.js"
import type { Graph } from "./graph.js"
import type { measure } from "./metrics.js"
import { type Contracts, type Finding, location, type Options, recordMatches, tally } from "./model.js"

interface Evaluation {
    options: Options
    model: Contracts
    graph: Graph
    facts?: Awaited<ReturnType<typeof inspect>>
    metrics: ReturnType<typeof measure>
    selfTest: { status: string; message: string }
    findings: Finding[]
}

function records(model: Contracts, findings: Finding[]) {
    let checks = 0,
        passed = 0
    const supported = new Set<string>()
    for (const task of model.tasks.values()) {
        const at = location(task)
        if (task.blockers.length || task.waitingFor.length || task.status !== "completed") {
            findings.push({
                ...at,
                severity: task.status === "completed" ? "VIOLATION" : "PENDING",
                rule: "task-status",
                message: `${task.id} is not ready for acceptance`,
            })
        }
        if (!task.requiredVerification.size || !task.acceptance.length || !task.owns.length) {
            findings.push({
                ...at,
                severity: "UNVERIFIED",
                rule: "task-contract",
                message: `Missing required verification, acceptance or owns in ${task.id}`,
            })
        }
        const results = [...task.requiredVerification.keys()].map((id) => {
            checks++
            if (recordMatches(task, id)) {
                passed++
                return true
            }
            const last = task.verification.filter((r) => r.check === id).at(-1)
            const severity = last?.result === "failed" || task.status === "completed" ? "VIOLATION" : "PENDING"
            findings.push({
                ...at,
                severity,
                rule: "latest-verification",
                message: `${id} not established: ${last?.result ?? "absent"}`,
            })
            return false
        })
        for (const ac of task.acceptance) {
            if (!model.ac.includes(ac))
                findings.push({ ...at, severity: "VIOLATION", rule: "unknown-ac", message: `Unknown acceptance id ${ac}` })
            else if (results.length && results.every(Boolean) && task.status === "completed") supported.add(ac)
        }
        for (const file of task.changedFiles) {
            if (!task.owns.some((own) => own.path === file || (own.kind === "module" && file.startsWith(`${own.path}/`)))) {
                findings.push({
                    ...at,
                    severity: "VIOLATION",
                    rule: "changed-path",
                    message: `${file} is outside ${task.id} ownership`,
                })
            }
        }
    }
    for (const ac of model.ac)
        if (!supported.has(ac)) findings.push({ ...location(model.top), severity: "PENDING", rule: "uncovered-ac", message: ac })
    if (!model.ac.length)
        findings.push({ ...location(model.top), severity: "UNVERIFIED", rule: "missing-ac", message: "No WS acceptance ids" })
    return { behavior: tally(checks, passed), acceptance: tally(model.ac.length, supported.size) }
}

export function report({ options, model, graph, facts, metrics, findings, selfTest }: Evaluation) {
    const { stage, scope, workstream } = options
    const whole = scope === "all"
    const acceptance = stage === "acceptance" && whole
    const evidence = acceptance ? records(model, findings) : undefined
    const applicable = findings.filter((f) => !(stage === "design" && f.rule === "REF-001" && f.severity === "PENDING"))
    const count = (name: Finding["severity"]) => findings.filter((item) => item.severity === name).length
    const counts = {
        tooling: count("TOOL_ERROR"),
        blocking: count("VIOLATION"),
        warning: count("RISK"),
        pending: count("PENDING"),
        unverifiable: count("UNVERIFIED"),
        notApplicable: count("NOT_APPLICABLE"),
    }
    const failed = counts.blocking > 0 || counts.unverifiable > 0
    const scopeComplete =
        whole && (stage === "design" || (model.selected.size > 0 && [...model.selected].every((id) => model.parts.has(id))))
    const gate =
        !counts.tooling &&
        !failed &&
        scopeComplete &&
        !applicable.some((f) => f.severity === "PENDING") &&
        selfTest.status === "passed" &&
        (stage === "design" || graph.coverage.edges.proven === graph.coverage.edges.total)
    const complete = gate && acceptance && Boolean(facts) && graph.coverage.edges.proven === graph.coverage.edges.total
    const exitCode = counts.tooling ? 2 : failed || (options.strict && (!gate || (stage === "acceptance" && !complete))) ? 1 : 0
    const verdict = counts.tooling ? "tooling_error" : failed ? "failed" : complete ? "conformant" : "incomplete"
    return {
        schemaVersion: 2 as const,
        workstream,
        stage,
        scope,
        verdict,
        exitCode,
        counts,
        stageGate: counts.tooling
            ? "TOOL_ERROR"
            : counts.blocking
              ? "VIOLATION"
              : counts.unverifiable
                ? "UNVERIFIED"
                : gate && (stage !== "acceptance" || complete)
                  ? "PASS"
                  : "PENDING",
        coverage: { complete, scopeComplete, ...graph.coverage, ...facts?.coverage, ...evidence },
        evidence: { selfTest, metrics, proofs: facts?.proofs, uses: facts?.uses },
        views: {
            expanded: graph.expanded,
            folded: graph.folded,
            matched: graph.matched,
            missing: graph.missing,
            extra: graph.extra,
            unknown: graph.unknown,
        },
        findings,
    }
}

type AnalysisReport = ReturnType<typeof report>

export function render(report: AnalysisReport) {
    return [
        `${report.workstream} (${report.stage}, ${report.scope})`,
        `Verdict: ${report.verdict}; stage: ${report.stageGate}; self-test: ${report.evidence.selfTest.status}`,
        `Coverage: ${JSON.stringify(report.coverage)}`,
        `Findings: ${JSON.stringify(report.counts)}`,
        ...report.findings.map((item) => `${item.severity} ${item.rule} ${item.file}:${item.line} ${item.message}`),
        `Metrics: ${JSON.stringify(report.evidence.metrics)}`,
        `Exit: ${report.exitCode}`,
    ].join("\n")
}

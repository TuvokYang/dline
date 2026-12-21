// The v1 pipeline returns findings without owning a process or output stream.

import fs from "node:fs"
import path from "node:path"

import { checkAstForTask, selfTestAst } from "./lib/checks-ast.js"
import { checkTaskAgainstWorkstream } from "./lib/checks-b2.js"
import { checkTaskHorizontally } from "./lib/checks-b3.js"
import { checkDependsOnReachability } from "./lib/checks-depends.js"
import { checkInterLevel, checkLayerSequence, checkRefinementCoverage, resolveNode } from "./lib/checks-interlevel.js"
import { checkCycles, checkIntraLayer } from "./lib/checks-intra.js"
import { checkTaskGraph } from "./lib/checks-task-graph.js"
import { buildDependencyGraph, checkDependencyCycles } from "./lib/dependency-graph.js"
import { evaluateAllGates } from "./lib/gate.js"
import { CODE_CONFORMANCE_SCOPE, dedupeFindings, runCodeConformanceScope, scopeSequence } from "./lib/invocation.js"
import { checkPortContracts } from "./lib/port-contracts.js"
import { checkPortRefinement } from "./lib/port-refinement.js"
import { computeExitCode, computeVerdict, jsonReport } from "./lib/report.js"
import { findStaleProjections, readWorkstreamStatus } from "./lib/status-model.js"
import { findRecordContradictions, readPlanGraph, readTasks } from "./lib/task-model.js"
import { readArchitectureMode, readSpecModel } from "./lib/ws-model.js"

export interface LegacyOptions {
    workstream: string
    scope: string
    selfTest: boolean
}

function toolingFinding(file, line, message, reproduce) {
    return {
        severity: "tooling",
        attribution: "tooling",
        stage: "0",
        file,
        line,
        rule: "tooling",
        message,
        reproduce,
    }
}

function ignoring(problems, diagram) {
    if (!diagram.ignored) return false
    const { owner, reason } = diagram.ignoreReason ?? {}
    if (!owner || !reason) {
        problems.push({
            severity: "blocking",
            attribution: "diagram",
            stage: "0",
            file: diagram.file,
            line: diagram.line,
            diagram: diagram.answers ?? diagram.layer,
            rule: "ignore-incomplete",
            message: "%% ignore: requires owner=<task> and reason=<why>",
        })
        return true
    }
    problems.push({
        severity: "not-checked",
        attribution: "diagram",
        stage: "0",
        file: diagram.file,
        line: diagram.line,
        diagram: diagram.answers ?? diagram.layer,
        rule: "ignored",
        message: `ignored by owner=${owner} reason=${reason}`,
    })
    return true
}

// Pairs each fine diagram with the coarser diagrams it refines. A declared
// `%% refines:` is authoritative and may name several diagrams; without it the
// verifier falls back to the single most-overlapping coarser diagram and marks
// the pair as inferred so its findings cannot block.
function refinementPairs(diagrams, findings) {
    const pairs = []
    const layered = diagrams.filter((diagram) => diagram.layer)
    const byId = new Map(layered.filter((diagram) => diagram.id).map((diagram) => [diagram.id, diagram]))
    for (const fine of layered) {
        if (fine.refines.length > 0) {
            const coarseSet = []
            for (const wanted of fine.refines) {
                const coarse = byId.get(wanted)
                if (!coarse) {
                    findings.push({
                        severity: "blocking",
                        attribution: "diagram",
                        stage: "3",
                        file: fine.file,
                        line: fine.line,
                        diagram: fine.id ?? fine.answers ?? fine.layer,
                        rule: "refines-unknown",
                        message: `%% refines: ${wanted} names no layered diagram with that %% id:`,
                    })
                    continue
                }
                coarseSet.push(coarse)
            }
            // A diagram that refines several coarser diagrams owes each node to
            // one of them, not to all of them: a node resolved in a sibling
            // coarse diagram is treated as local for the others.
            for (const coarse of coarseSet) {
                const allowedLocalNodes = new Set()
                for (const node of fine.nodes.values()) {
                    if (resolveNode(node, coarse, fine).node) continue
                    if (coarseSet.some((sibling) => sibling !== coarse && resolveNode(node, sibling, fine).node)) {
                        allowedLocalNodes.add(node.id)
                    }
                }
                pairs.push({ coarse, fine, declared: true, allowedLocalNodes })
            }
            continue
        }
        let best = null
        for (const candidate of layered) {
            if (candidate === fine) continue
            if (Number(candidate.layer.slice(1)) >= Number(fine.layer.slice(1))) continue
            let overlap = 0
            for (const node of fine.nodes.values()) {
                if (candidate.nodes.has(node.id)) overlap += 2
                else if ([...candidate.nodes.values()].some((other) => other.label === node.label)) overlap += 1
            }
            if (!best || overlap > best.overlap) best = { diagram: candidate, overlap }
        }
        if (best) pairs.push({ coarse: best.diagram, fine, declared: false })
    }
    return pairs
}

// One finding per condition across the set keeps the report readable: the
// defect is the habit, not the individual diagram.
function reportSetAnnotations(checked, findings) {
    const missingLayer = checked.filter((diagram) => !diagram.layer)
    if (missingLayer.length > 0) {
        findings.push({
            severity: "unverifiable",
            attribution: "diagram",
            stage: "0",
            file: missingLayer[0].file,
            line: missingLayer[0].line,
            diagram: null,
            rule: "layer-annotation-missing",
            message: `${missingLayer.length} of ${checked.length} diagram(s) have no %% layer: annotation, so inter-level refinement cannot be judged; first at line ${missingLayer[0].line}`,
        })
    }
    const missingKind = checked.filter((diagram) => !diagram.kind)
    if (missingKind.length > 0) {
        findings.push({
            severity: "not-checked",
            attribution: "diagram",
            stage: "0",
            file: missingKind[0].file,
            line: missingKind[0].line,
            diagram: null,
            rule: "kind-annotation-missing",
            message: `${missingKind.length} diagram(s) have no %% kind: annotation and were checked as structure; a protocol or state flow must declare %% kind: flow`,
        })
    }
    const missingId = checked.filter((diagram) => diagram.layer && !diagram.id)
    if (missingId.length > 0) {
        findings.push({
            severity: "not-checked",
            attribution: "diagram",
            stage: "0",
            file: missingId[0].file,
            line: missingId[0].line,
            diagram: null,
            rule: "id-annotation-missing",
            message: `${missingId.length} layered diagram(s) have no %% id:, so no other diagram can declare that it refines them`,
        })
    }
    const missingAnswers = checked.filter((diagram) => !diagram.answers)
    if (missingAnswers.length > 0) {
        findings.push({
            severity: "not-checked",
            attribution: "diagram",
            stage: "0",
            file: missingAnswers[0].file,
            line: missingAnswers[0].line,
            diagram: null,
            rule: "answers-annotation-missing",
            message: `${missingAnswers.length} diagram(s) have no %% answers: annotation, so the single question each owns is not recorded`,
        })
    }
    const inferred = checked.filter((diagram) => diagram.layer && diagram.layer !== "L0" && diagram.refines.length === 0)
    if (inferred.length > 0) {
        findings.push({
            severity: "not-checked",
            attribution: "diagram",
            stage: "3",
            file: inferred[0].file,
            line: inferred[0].line,
            diagram: null,
            rule: "refinement-undeclared",
            message: `${inferred.length} layered diagram(s) below L0 declare no %% refines:, so their refinement pairing is inferred by overlap and its findings are reported for review only`,
        })
    }
    const duplicateIds = new Map()
    for (const diagram of checked) {
        if (!diagram.id) continue
        duplicateIds.set(diagram.id, (duplicateIds.get(diagram.id) ?? 0) + 1)
    }
    for (const [id, count] of duplicateIds) {
        if (count <= 1) continue
        const first = checked.find((diagram) => diagram.id === id)
        findings.push({
            severity: "blocking",
            attribution: "diagram",
            stage: "0",
            file: first.file,
            line: first.line,
            diagram: id,
            rule: "id-duplicate",
            message: `%% id: ${id} is declared by ${count} diagrams; an identity must be unique in the set`,
        })
    }
}

function runWorkstreamScope({ spec, findings, deferCoverage = false }) {
    for (const parsed of spec.diagrams) {
        for (const problem of parsed.problems) {
            findings.push(
                toolingFinding(
                    problem.file,
                    problem.line,
                    problem.message,
                    "the statement uses syntax outside the declared subset",
                ),
            )
        }
    }

    const checked = []
    for (const parsed of spec.diagrams) {
        if (parsed.problems.length > 0) continue
        if (ignoring(findings, parsed.diagram)) continue
        checked.push(parsed.diagram)
    }

    reportSetAnnotations(checked, findings)
    findings.push(...checkLayerSequence(checked))

    for (const diagram of checked) {
        findings.push(...checkCycles(diagram))
        findings.push(...checkIntraLayer(diagram, spec.labelVocabulary))
        findings.push(...checkPortContracts(diagram))
    }

    findings.push(...checkDependencyCycles(buildDependencyGraph(checked.map((diagram) => ({ diagram }))), "workstream"))
    const pairs = refinementPairs(checked, findings)
    for (const { coarse, fine, declared, allowedLocalNodes } of pairs) {
        findings.push(...checkInterLevel(coarse, fine, { declared, allowedLocalNodes, coverageCheckedAtSet: true }))
        if (declared) findings.push(...checkPortRefinement(coarse, fine))
    }
    if (!deferCoverage) findings.push(...checkRefinementCoverage(checked, pairs))
    return checked
}

async function runTaskScope({ spec, tasks, gates, scopeTaskId, findings, repoRoot }) {
    const task = tasks.get(scopeTaskId)
    if (!task) {
        findings.push(toolingFinding(null, null, `task ${scopeTaskId} has no directory under tasks/`, "check the task id"))
        return null
    }

    for (const parsed of task.diagrams) {
        for (const problem of parsed.problems) {
            findings.push(
                toolingFinding(
                    problem.file,
                    problem.line,
                    problem.message,
                    "the statement uses syntax outside the declared subset",
                ),
            )
        }
    }

    const checked = []
    for (const parsed of task.diagrams) {
        if (parsed.problems.length > 0) continue
        if (ignoring(findings, parsed.diagram)) continue
        checked.push(parsed.diagram)
    }
    findings.push(...checkLayerSequence(checked, { scope: "task" }))

    const eligible = []
    const wsDiagrams = spec.diagrams
        .filter((parsed) => parsed.problems.length === 0 && !parsed.diagram.ignored)
        .map((parsed) => parsed.diagram)

    for (const diagram of checked) {
        const checks = [
            ...checkCycles(diagram),
            ...checkIntraLayer(diagram, spec.labelVocabulary),
            ...checkPortContracts(diagram),
            ...checkTaskAgainstWorkstream({
                taskId: task.id,
                taskDiagram: diagram,
                wsDiagrams,
                labelVocabulary: spec.labelVocabulary,
                specText: spec.specText,
            }),
        ]
        findings.push(...checks)
        if (!checks.some((entry) => ["blocking", "unverifiable", "tooling"].includes(entry.severity))) {
            eligible.push(diagram)
        }
    }

    findings.push(...checkTaskHorizontally({ entries: checked.map((diagram) => ({ taskId: task.id, diagram })), wsDiagrams }))
    const gate = gates.get(task.id)
    if (gate.astAllowed) {
        if (checked.length === 0) {
            findings.push({
                severity: "unverifiable",
                attribution: "diagram",
                stage: "6",
                file: task.planPath,
                line: null,
                diagram: task.id,
                rule: "no-task-diagram",
                message: `${task.id} has implementation evidence but no readable architecture diagram, so implementation claims cannot be anchored`,
                task: task.id,
            })
        } else {
            findings.push(
                ...(await checkAstForTask({ task: { ...task, diagrams: checked }, wsModules: spec.moduleTable, repoRoot })),
            )
        }
    }
    if (!gate.readyForConformance) {
        findings.push({
            severity: "pending",
            attribution: "diagram",
            stage: "6",
            file: task.progressPath,
            line: task.statusLine,
            diagram: task.id,
            rule: "ast-postponed",
            message: `${gate.astAllowed ? "read-only implementation checks ran; conformance postponed" : "implementation checks postponed"}: ${gate.reasons.join("; ")}`,
            task: task.id,
        })
    }
    return eligible
}

function runCrossTaskScope({ spec, tasks, gates, planGraph, planPath, findings }) {
    findings.push(...checkTaskGraph(planGraph, planPath))
    const wsDiagrams = spec.diagrams
        .filter((parsed) => parsed.problems.length === 0 && !parsed.diagram.ignored)
        .map((parsed) => parsed.diagram)
    findings.push(...checkDependsOnReachability({ tasks, planGraph, wsDiagrams, planPath }))

    const entries = []
    for (const task of tasks.values()) {
        for (const parsed of task.diagrams) {
            if (parsed.problems.length > 0 || parsed.diagram.ignored) continue
            entries.push({ taskId: task.id, diagram: parsed.diagram })
        }
    }
    if (entries.length === 0) {
        findings.push({
            severity: "not-checked",
            attribution: "diagram",
            stage: "5",
            file: null,
            line: null,
            diagram: null,
            rule: "no-task-diagrams",
            message: "no task diagrams are available for horizontal comparison",
        })
        return
    }
    findings.push(...checkTaskHorizontally({ entries, wsDiagrams }))

    // A task that cannot run its own gate cannot support a horizontal claim either.
    for (const task of tasks.values()) {
        const gate = gates.get(task.id)
        if (gate.readyForConformance) continue
        findings.push({
            severity: "pending",
            attribution: "diagram",
            stage: "5",
            file: task.progressPath,
            line: task.statusLine,
            diagram: task.id,
            rule: "horizontal-input-pending",
            message: `${task.id} participates in cross-task comparison while unfinished: ${gate.reasons.join("; ")}`,
            task: task.id,
        })
    }
}

export async function verifyLegacy(options: LegacyOptions) {
    const findings = []
    const executedScopes = []
    let selfTestEvidence = options.selfTest
        ? { status: "not_run", message: "mutation self-test has not run" }
        : { status: "skipped", message: "disabled by --no-self-test" }
    const repoRoot = process.cwd()
    const workstreamDir = path.resolve(repoRoot, options.workstream)
    const specPath = path.join(workstreamDir, "spec.md")
    if (!fs.existsSync(specPath)) return legacyError(options, "spec.md not found")
    const admission = readArchitectureMode(fs.readFileSync(specPath, "utf8"))
    if (admission.state !== "admitted") {
        if (admission.state === "tooling") return legacyError(options, admission.reason, admission.line)
        const unsupported = admission.state === "unsupported"
        findings.push({
            severity: unsupported ? "warning" : "not-applicable",
            attribution: "diagram",
            stage: "0",
            file: path.relative(repoRoot, specPath),
            line: admission.line ?? null,
            rule: unsupported ? "architecture-mode-unsupported" : "architecture-mode-missing",
            message: unsupported
                ? `unsupported Architecture-Mode: ${admission.mode}`
                : "Workstream does not opt in; verification was skipped",
        })
        const summary = buildSummary({
            options,
            spec: null,
            tasks: new Map(),
            gates: new Map(),
            findings,
            stale: [],
            applicable: unsupported,
        })
        return jsonReport({ findings, summary })
    }

    const spec = readSpecModel(workstreamDir)
    if (spec.error) return legacyError(options, spec.error.message)
    if (!spec.labelVocabulary) {
        findings.push({
            severity: "unverifiable",
            attribution: "diagram",
            stage: "2",
            file: spec.specPath,
            line: null,
            diagram: null,
            rule: "label-vocabulary-missing",
            message: "spec does not declare the normative arrow-label sentence, so every solid label is unverifiable",
        })
    }

    const taskModel = readTasks(workstreamDir)
    for (const problem of taskModel.problems) {
        findings.push(
            toolingFinding(
                problem.file,
                null,
                problem.message,
                "the file uses YAML outside the supported subset; extend yaml-lite or fix the document",
            ),
        )
    }

    const planPath = path.join(workstreamDir, "plan.md")
    const planGraph = fs.existsSync(planPath)
        ? readPlanGraph(fs.readFileSync(planPath, "utf8"))
        : { tasks: [], error: "plan.md not found" }
    if (planGraph.error) {
        findings.push({
            severity: "not-checked",
            attribution: "diagram",
            stage: "6",
            file: path.relative(repoRoot, planPath),
            line: null,
            diagram: null,
            rule: "task-graph-missing",
            message: `${planGraph.error}; upstream dependency propagation is not verified`,
        })
    }

    const gates = evaluateAllGates(taskModel.tasks, planGraph)

    for (const task of taskModel.tasks.values()) {
        for (const contradiction of findRecordContradictions(task)) {
            findings.push({
                severity: "blocking",
                attribution: "record",
                stage: "6",
                file: contradiction.file,
                line: task.statusLine,
                diagram: task.id,
                rule: contradiction.rule,
                message: contradiction.message,
                task: task.id,
            })
        }
    }

    let wsCoverage = []
    const taskCoverage = []
    const requestedScopes = scopeSequence(options.scope, [...taskModel.tasks.keys()])
    for (const scope of requestedScopes) {
        let executed = true
        if (scope === "workstream") {
            wsCoverage = runWorkstreamScope({ spec, findings, deferCoverage: options.scope === "all" })
        } else if (scope === "cross-task") {
            runCrossTaskScope({
                spec,
                tasks: taskModel.tasks,
                gates,
                planGraph,
                planPath: path.relative(repoRoot, planPath),
                findings,
            })
        } else if (scope.startsWith("task:") && scope.length > "task:".length) {
            const eligible = await runTaskScope({
                spec,
                tasks: taskModel.tasks,
                gates,
                scopeTaskId: scope.slice("task:".length),
                findings,
                repoRoot,
            })
            taskCoverage.push(...(eligible ?? []))
        } else if (scope === CODE_CONFORMANCE_SCOPE) {
            findings.push(
                ...(await runCodeConformanceScope({
                    spec,
                    tasks: taskModel.tasks,
                    gates,
                    planGraph,
                    planPath: path.relative(repoRoot, planPath),
                    repoRoot,
                    workstreamDir,
                })),
            )
        } else {
            executed = false
            findings.push(toolingFinding(null, null, `unknown --scope value: ${scope}`, "use --help to inspect supported scopes"))
        }
        if (executed) executedScopes.push(scope)
    }

    if (options.scope === "all") {
        const diagrams = [...wsCoverage, ...taskCoverage]
        reportSetAnnotations(diagrams, findings)
        const pairs = refinementPairs(diagrams, findings)
        findings.push(...checkRefinementCoverage(wsCoverage, pairs))
    }

    if (options.selfTest) {
        const result = await selfTestAst()
        selfTestEvidence = { status: result.ok ? "passed" : "failed", message: result.message }
        if (!result.ok) {
            findings.push(
                toolingFinding(
                    null,
                    null,
                    `AST mutation self-test failed: ${result.message}`,
                    "node .memory-bank/architecture/dist/verify.js --workstream <dir>",
                ),
            )
        }
    }

    const stale = findStaleProjections(taskModel.tasks, readWorkstreamStatus(workstreamDir))
    const finalFindings = dedupeFindings(findings)
    const summary = buildSummary({
        options,
        spec,
        tasks: taskModel.tasks,
        gates,
        findings: finalFindings,
        stale,
        applicable: true,
        executedScopes,
        selfTestEvidence,
    })

    return jsonReport({ findings: finalFindings, summary })
}

function buildSummary({
    options,
    spec,
    tasks,
    gates,
    findings,
    stale,
    applicable = true,
    executedScopes = [],
    selfTestEvidence = null,
}) {
    const diagramCount = spec ? spec.diagrams.filter((parsed) => parsed.problems.length === 0).length : 0
    const taskDiagramCount = [...tasks.values()].reduce(
        (total, task) => total + task.diagrams.filter((parsed) => parsed.problems.length === 0).length,
        0,
    )
    const requiredScopes = applicable ? scopeSequence("all", [...tasks.keys()]) : []
    const executed = [...new Set(executedScopes)]
    const executedSet = new Set(executed)
    const missingScopes = requiredScopes.filter((scope) => !executedSet.has(scope))
    const selfTest =
        selfTestEvidence ??
        (options.selfTest
            ? { status: "not_run", message: "mutation self-test has not run" }
            : { status: "skipped", message: "disabled by --no-self-test" })
    const coverage = {
        mode: options.scope === "all" ? "delivery" : "diagnostic",
        complete: Boolean(applicable && options.scope === "all" && missingScopes.length === 0 && selfTest.status === "passed"),
        requiredScopes,
        executedScopes: executed,
        missingScopes,
    }
    return {
        workstream: options.workstream ?? null,
        scope: options.scope,
        diagramCount,
        taskDiagramCount,
        taskCount: tasks.size,
        astGatedCount: [...gates.values()].filter((gate) => gate.astAllowed).length,
        staleProjections: stale,
        applicable,
        coverage,
        evidence: { selfTest },
        verdict: computeVerdict(findings, { applicable, coverageComplete: coverage.complete }),
        exitCode: computeExitCode(findings),
    }
}

export function legacyError(options: LegacyOptions, message: string, line: number | null = null, crashed = false) {
    const findings = [toolingFinding(options.workstream || null, line, message, "check the invocation and input files")]
    const summary = buildSummary({
        options,
        spec: null,
        tasks: new Map(),
        gates: new Map(),
        findings,
        stale: [],
        selfTestEvidence: crashed ? { status: "failed", message: "verifier crashed before evidence completion" } : null,
    })
    return jsonReport({ findings, summary })
}

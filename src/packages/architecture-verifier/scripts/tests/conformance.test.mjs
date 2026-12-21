import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { canonicalNodeKey, normalizeArchitectureIdentity, resolveArchitectureNode } from "../../dist/lib/architecture-identity.js"
import { checkTaskHorizontally } from "../../dist/lib/checks-b3.js"
import {
    boundaryRelation,
    checkCodeConformance,
    classifyArtifactSymbol,
    classifyExpectationMismatch,
    findAuthorityConflicts,
    findBoundaryConflicts,
    proveEvidenceEdge,
} from "../../dist/lib/checks-code-conformance.js"
import { checkDependsOnReachability } from "../../dist/lib/checks-depends.js"
import { parseFlowchart } from "../../dist/lib/mermaid-parse.js"

function diagram(source, file = "plan.md") {
    const parsed = parseFlowchart(source.trim().split(/\r?\n/), { file, firstLine: 1 })
    assert.deepEqual(parsed.problems, [])
    return parsed.diagram
}

function importEdge(importer, target, { typeOnly = false } = {}) {
    return {
        importer,
        importerAbsolute: `/repo/${importer}`,
        project: "root",
        specifier: `./${target}`,
        kind: "import",
        typeOnly,
        bindings: [],
        line: 1,
        target: {
            kind: "workspace",
            path: target,
            absolute: `/repo/${target}`,
            project: "root",
        },
    }
}

test("uses NFKC Unicode identity and reports same-priority ambiguity instead of guessing", () => {
    assert.equal(normalizeArchitectureIdentity(" Ａ—订单_处理器 "), "a订单处理器")
    assert.equal(normalizeArchitectureIdentity("Cafe\u0301"), normalizeArchitectureIdentity("Café"))

    const coarse = diagram(`
flowchart LR
    First[Café]
    Second[Cafe\u0301]
`)
    const fine = diagram(`
flowchart LR
    Target[ＣＡＦÉ]
`)
    const resolution = resolveArchitectureNode(fine.nodes.get("Target"), coarse, fine)
    assert.equal(resolution.node, null)
    assert.equal(resolution.strategy, "ambiguous-label")
    assert.deepEqual(
        resolution.candidates.map((node) => node.id),
        ["First", "Second"],
    )
    assert.equal(canonicalNodeKey(coarse, "First"), canonicalNodeKey(coarse, "Second"))
})

test("explicit concepts cannot fall back to a conflicting id or label", () => {
    const fine = diagram("flowchart LR\n%% concept: Shared = RequiredAuthority\nShared[Same label]")
    for (const annotation of ["", "%% concept: Shared = DifferentAuthority\n"]) {
        const coarse = diagram(`flowchart LR\n${annotation}Shared[Same label]`)
        assert.equal(resolveArchitectureNode(fine.nodes.get("Shared"), coarse, fine).node, null)
    }
    // A concept may explicitly name a parent id, even under a broader concept.
    const explicitId = diagram("flowchart LR\n%% concept: RequiredAuthority = Authority\nRequiredAuthority[RequiredAuthority]")
    assert.equal(resolveArchitectureNode(fine.nodes.get("Shared"), explicitId, fine).node?.id, "RequiredAuthority")
    for (const coarse of [
        diagram("flowchart LR\n%% concept: Renamed = RequiredAuthority\nRenamed[Other label]"),
        diagram("flowchart LR\nRequiredAuthority[Other label]"),
        diagram("flowchart LR\nRenamed[RequiredAuthority]"),
    ]) {
        assert.equal(resolveArchitectureNode(fine.nodes.get("Shared"), coarse, fine).strategy, "concept")
    }
})

test("collects repeatable artifact annotations and keeps invalid node, role and expectation as actionable findings", () => {
    const parsed = parseFlowchart(
        [
            "flowchart LR",
            "    %% artifact: Service role=declaration path=src/service.ts symbol=Service expect=present",
            "    %% artifact: Service role=writer path=src/service.ts symbol=save expect=present",
            "    %% artifact: Missing role=reader path=src/missing.ts expect=present",
            "    %% artifact: Service role=owner path=src/service.ts expect=present",
            "    %% artifact: Service role=reader path=src/service.ts expect=sometimes",
            "    %% refined: Service",
            "    %%+ value: true",
            "    Service[Service] -->|hands| Ready[Ready]",
        ],
        { file: "plan.md", firstLine: 1 },
    )
    assert.deepEqual(parsed.problems, [])
    assert.equal(parsed.diagram.artifacts.get("Service").length, 4)
    assert.deepEqual(parsed.diagram.annotationFindings.map((finding) => finding.rule).sort(), [
        "artifact-expectation-unknown",
        "artifact-node-unknown",
        "artifact-role-unknown",
    ])
})

test("detects an arbitrary-length SCC formed only after three task diagrams are merged", () => {
    const entries = [
        { taskId: "TASK-A", diagram: diagram("flowchart LR\nA[A] -->|hands| B[B]", "a.md") },
        { taskId: "TASK-B", diagram: diagram("flowchart LR\nB[B] -->|hands| C[C]", "b.md") },
        { taskId: "TASK-C", diagram: diagram("flowchart LR\nC[C] -->|hands| A[A]", "c.md") },
    ]
    const cycles = checkTaskHorizontally({ entries }).filter((finding) => finding.rule === "cross-task-cycle")
    assert.equal(cycles.length, 1)
    assert.match(cycles[0].message, /TASK-A.*TASK-B.*TASK-C|TASK-A.*TASK-C.*TASK-B/)
})

test("excludes task-local and note nodes from horizontal dependency cycles", () => {
    const entries = [
        {
            taskId: "TASK-A",
            diagram: diagram("flowchart LR\n%% local-only: B\nA[A] -->|local step| B[B]", "a.md"),
        },
        {
            taskId: "TASK-B",
            diagram: diagram("flowchart LR\n%% note-node: C\nB[B] -->|visible constraint| C[C]", "b.md"),
        },
        {
            taskId: "TASK-C",
            diagram: diagram("flowchart LR\n%% local-only: C\nC[C] -->|local step| A[A]", "c.md"),
        },
    ]
    const cycles = checkTaskHorizontally({ entries }).filter((finding) => finding.rule === "cross-task-cycle")
    assert.equal(cycles.length, 0)
})

test("requires a nonzero Workstream path between artifact-owned upstream and downstream nodes", () => {
    const ws = diagram("flowchart LR\nA[A] -->|hands| B[B]", "spec.md")
    const upstreamDiagram = diagram(
        `
flowchart LR
    %% artifact: A role=writer path=src/a.ts expect=present
    A[A]
`,
        "upstream.md",
    )
    const downstreamSameNode = diagram(
        `
flowchart LR
    %% artifact: A role=reader path=src/downstream.ts expect=present
    A[A]
`,
        "downstream.md",
    )
    const downstreamReachable = diagram(
        `
flowchart LR
    %% artifact: B role=reader path=src/downstream.ts expect=present
    B[B]
`,
        "downstream.md",
    )
    const planGraph = {
        error: null,
        tasks: [{ id: "TASK-B", dependsOn: ["TASK-A"], line: 2 }],
    }
    const task = (id, owns, taskDiagram) => ({ id, owns, diagrams: [{ problems: [], diagram: taskDiagram }] })

    let findings = checkDependsOnReachability({
        tasks: new Map([
            ["TASK-A", task("TASK-A", [{ path: "src/a.ts", kind: "module", selector: null }], upstreamDiagram)],
            ["TASK-B", task("TASK-B", [{ path: "src/downstream.ts", kind: "module", selector: null }], downstreamSameNode)],
        ]),
        planGraph,
        wsDiagrams: [ws],
        planPath: "plan.md",
    })
    assert.equal(
        findings.some((finding) => finding.rule === "depends-on-not-explained-by-diagram"),
        true,
    )

    findings = checkDependsOnReachability({
        tasks: new Map([
            ["TASK-A", task("TASK-A", [{ path: "src/a.ts", kind: "module", selector: null }], upstreamDiagram)],
            ["TASK-B", task("TASK-B", [{ path: "src/downstream.ts", kind: "module", selector: null }], downstreamReachable)],
        ]),
        planGraph,
        wsDiagrams: [ws],
        planPath: "plan.md",
    })
    assert.equal(
        findings.some((finding) => finding.rule === "depends-on-not-explained-by-diagram"),
        false,
    )
})

test("classifies present, absent and generated expectations by task completion state", async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dline-conformance-expectation-"))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.writeFileSync(path.join(root, "src/generated.ts"), "export const generated = true\n")

    const taskDiagram = diagram(`
flowchart LR
    %% id: TASK-expectation
    %% artifact: Missing
    %%+ role: declaration
    %%+ path: src/missing.ts
    %% refined: Missing
    %%+ value: true
    %% artifact: Deleted
    %%+ role: declaration
    %%+ path: src/deleted.ts
    %%+ expect: absent
    %% refined: Deleted
    %%+ value: true
    %% artifact: Generated
    %%+ role: generated
    %%+ path: src/generated.ts
    %%+ expect: generated
    %%+ source: proto/demo.proto
    %%+ provenance: generator
    %% refined: Generated
    %%+ value: true
    Missing[Missing] -.->|a| Deleted[Deleted]
    Deleted -.->|b| Generated[Generated]
`)
    const makeTask = (status) => ({
        id: "TASK-X",
        status,
        owns: [],
        reads: [],
        diagrams: [{ problems: [], diagram: taskDiagram }],
        evidenceProblems: [],
        requiredVerification: new Map(),
        verification: [],
        planPath: "plan.md",
        goalsPath: "goals.yaml",
    })
    const codeSnapshot = {
        imports: [],
        protoServices: [],
        diagnostics: [],
        generated: [
            {
                path: "src/generated.ts",
                state: "present",
                canonicalSource: "proto/demo.proto",
            },
        ],
    }
    const run = (status) =>
        checkCodeConformance({
            spec: { diagrams: [] },
            tasks: new Map([["TASK-X", makeTask(status)]]),
            repoRoot: root,
            codeSnapshot,
        })

    let findings = await run("active")
    assert.deepEqual(
        findings.filter((finding) => finding.rule === "artifact-expectation-mismatch").map((finding) => finding.severity),
        ["warning"],
    )
    findings = await run("completed")
    assert.deepEqual(
        findings.filter((finding) => finding.rule === "artifact-expectation-mismatch").map((finding) => finding.severity),
        ["blocking"],
    )
})

test("uses the library-local Tree-sitter closure without a target tsconfig", async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dline-conformance-tree-sitter-"))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    fs.mkdirSync(path.join(root, "src"), { recursive: true })
    fs.writeFileSync(
        path.join(root, "src/a.ts"),
        'import { b } from "./b"\nimport type { Shape } from "./types"\nexport const a: Shape = b()\n',
    )
    fs.writeFileSync(path.join(root, "src/b.ts"), 'import { c } from "./c"\nexport function b(){ return c() }\n')
    fs.writeFileSync(path.join(root, "src/c.ts"), 'import { a } from "./a"\nexport function c(){ return a }\n')
    fs.writeFileSync(path.join(root, "src/types.ts"), "export type Shape = number\n")

    const task = {
        id: "TASK-TREE-SITTER",
        status: "completed",
        owns: ["a.ts", "b.ts", "c.ts", "types.ts"].map((file) => ({ path: `src/${file}`, kind: "module", selector: null })),
        reads: [],
        diagrams: [],
        requiredVerification: new Map(),
        verification: [],
        planPath: "plan.md",
        goalsPath: "goals.yaml",
    }
    const findings = await checkCodeConformance({
        spec: { diagrams: [] },
        tasks: new Map([[task.id, task]]),
        repoRoot: root,
    })

    assert.equal(
        findings.some((finding) => finding.rule === "runtime-scc" && finding.severity === "blocking"),
        true,
    )
    assert.equal(
        findings.some((finding) => finding.rule === "code-fact-diagnostic" && /typescript|tsconfig/i.test(finding.message)),
        false,
    )
    assert.equal(
        findings.some(
            (finding) =>
                finding.rule === "actual-edge-undeclared" &&
                finding.file === "src/a.ts" &&
                /types\.ts/.test(finding.message) &&
                /runtime/.test(finding.message),
        ),
        false,
    )
})

test("separates expectation, explicit authority and owned-boundary severity from write permission", () => {
    assert.equal(classifyExpectationMismatch("completed"), "blocking")
    assert.equal(classifyExpectationMismatch("active"), "warning")
    assert.equal(classifyExpectationMismatch("blocked"), "warning")

    const authority = findAuthorityConflicts([
        { taskId: "TASK-A", status: "completed", fact: "canonical-state", writer: "WriterA", file: "a.md" },
        { taskId: "TASK-B", status: "completed", fact: "canonical-state", writer: "WriterB", file: "b.md" },
        { taskId: "TASK-C", status: "active", fact: "other-state", writer: "WriterC", file: "c.md" },
        { taskId: "TASK-D", status: "completed", fact: "other-state", writer: "WriterD", file: "d.md" },
    ])
    assert.equal(authority.find((finding) => finding.message.includes("canonical-state"))?.severity, "blocking")
    assert.equal(authority.find((finding) => finding.message.includes("other-state"))?.severity, "warning")

    assert.equal(
        boundaryRelation(
            { path: "SRC/State.ts", kind: "module", selector: null },
            { path: "src/state.ts", kind: "symbol", selector: "save" },
        ).relation,
        "overlap",
    )
    assert.equal(
        boundaryRelation(
            { path: "src/state.ts", kind: "symbol", selector: "read" },
            { path: "src/state.ts", kind: "symbol", selector: "save" },
        ).relation,
        "disjoint",
    )
    assert.equal(
        boundaryRelation(
            { path: "src/state.ts", kind: "section", selector: "Persistence" },
            { path: "src/state.ts", kind: "symbol", selector: "save" },
        ).relation,
        "unknown",
    )

    const boundary = findBoundaryConflicts([
        {
            taskId: "TASK-A",
            status: "completed",
            boundaries: [{ path: "src/state.ts", kind: "module", selector: null }],
        },
        {
            taskId: "TASK-B",
            status: "completed",
            boundaries: [{ path: "src/state.ts", kind: "symbol", selector: "save" }],
        },
        {
            taskId: "TASK-C",
            status: "completed",
            boundaries: [{ path: "src/state.ts", kind: "section", selector: "Persistence" }],
        },
    ])
    assert.equal(
        boundary.some((finding) => finding.rule === "owned-boundary-overlap" && finding.severity === "blocking"),
        true,
    )
    assert.equal(
        boundary.some((finding) => finding.rule === "owned-boundary-unverifiable" && finding.severity === "warning"),
        true,
    )
})

test("proves only observable wiring and marks semantic adapters unverifiable", () => {
    const codeSnapshot = {
        imports: [
            importEdge("src/direct.ts", "src/target.ts"),
            importEdge("src/producer.ts", "src/port.ts", { typeOnly: true }),
            importEdge("src/consumer.ts", "src/port.ts", { typeOnly: true }),
            importEdge("src/assembly.ts", "src/producer.ts"),
            importEdge("src/assembly.ts", "src/consumer.ts"),
            importEdge("src/emitter.ts", "src/event.ts"),
            importEdge("src/receiver.ts", "src/event.ts"),
            importEdge("src/caller.ts", "src/callback.ts", { typeOnly: true }),
            importEdge("src/callee.ts", "src/callback.ts", { typeOnly: true }),
        ],
        protoServices: [
            {
                fullName: "demo.v1.DemoService",
                methods: [{ name: "ping" }],
            },
        ],
        generated: [],
        diagnostics: [],
    }
    const presentArtifacts = new Set([
        "src/direct.ts",
        "src/target.ts",
        "src/producer.ts",
        "src/consumer.ts",
        "src/assembly.ts",
        "src/port.ts",
        "src/emitter.ts",
        "src/receiver.ts",
        "src/event.ts",
        "src/caller.ts",
        "src/callee.ts",
        "src/callback.ts",
        "src/rpc-client.ts",
        "src/rpc-server.ts",
    ])
    const endpoint = (path) => ({ path })
    const cases = [
        {
            kind: "direct_import",
            emit: endpoint("src/direct.ts"),
            receive: endpoint("src/target.ts"),
        },
        {
            kind: "injected_port",
            emit: endpoint("src/producer.ts"),
            receive: endpoint("src/consumer.ts"),
            contract: endpoint("src/port.ts"),
        },
        {
            kind: "composition",
            emit: endpoint("src/producer.ts"),
            receive: endpoint("src/consumer.ts"),
            assembly: endpoint("src/assembly.ts"),
        },
        {
            kind: "event",
            emit: endpoint("src/emitter.ts"),
            receive: endpoint("src/receiver.ts"),
            contract: endpoint("src/event.ts"),
        },
        {
            kind: "callback",
            emit: endpoint("src/caller.ts"),
            receive: endpoint("src/callee.ts"),
            contract: endpoint("src/callback.ts"),
        },
        {
            kind: "rpc",
            emit: endpoint("src/rpc-client.ts"),
            receive: endpoint("src/rpc-server.ts"),
            rpc: { service: "demo.v1.DemoService", method: "ping" },
        },
    ]

    const expectedStatus = new Map([
        ["direct_import", "proven"],
        ["injected_port", "unverifiable"],
        ["composition", "unverifiable"],
        ["event", "unverifiable"],
        ["callback", "unverifiable"],
        ["rpc", "unverifiable"],
    ])
    for (const edge of cases) {
        const proof = proveEvidenceEdge({ edge, codeSnapshot, presentArtifacts })
        assert.equal(proof.status, expectedStatus.get(edge.kind), `${edge.kind}: ${proof.reason}`)
        assert.equal(proof.proven, proof.status === "proven")
        assert.equal(proof.adapter, edge.kind)
    }

    const receiveAsCompositionRoot = proveEvidenceEdge({
        edge: {
            kind: "composition",
            emit: endpoint("src/producer.ts"),
            receive: endpoint("src/assembly.ts"),
        },
        codeSnapshot,
        presentArtifacts,
    })
    assert.equal(receiveAsCompositionRoot.status, "unverifiable", receiveAsCompositionRoot.reason)
    assert.equal(receiveAsCompositionRoot.proven, false)

    for (const edge of cases.filter((edge) => ["injected_port", "composition", "event", "callback"].includes(edge.kind))) {
        const indirect = proveEvidenceEdge({ edge, codeSnapshot: { ...codeSnapshot, imports: [] }, presentArtifacts })
        assert.equal(
            indirect.status,
            "unverifiable",
            `${edge.kind}: an unmodelled contextual binding is not a contradicted connection`,
        )
    }
    const absentAssembly = proveEvidenceEdge({
        edge: {
            kind: "composition",
            emit: endpoint("src/producer.ts"),
            receive: endpoint("src/consumer.ts"),
            assembly: endpoint("src/missing.ts"),
        },
        codeSnapshot,
        presentArtifacts,
    })
    assert.equal(absentAssembly.status, "contradicted")

    const missing = proveEvidenceEdge({
        edge: { kind: "direct_import", emit: endpoint("src/producer.ts"), receive: endpoint("src/target.ts") },
        codeSnapshot,
        presentArtifacts,
    })
    assert.equal(missing.status, "contradicted")
})

test("uses declaration facts as positive symbol evidence without inferring absence", () => {
    const codeSnapshot = {
        treeSitterFacts: [
            {
                path: "src/service.ts",
                category: "declarations",
                capture: "name.definition.class",
                text: "Service",
            },
        ],
    }
    assert.equal(
        classifyArtifactSymbol({ artifact: { path: "src/service.ts", symbol: "Service" }, codeSnapshot }).status,
        "proven",
    )
    assert.equal(
        classifyArtifactSymbol({ artifact: { path: "src/service.ts", symbol: "service" }, codeSnapshot }).status,
        "unverifiable",
    )
    assert.equal(
        classifyArtifactSymbol({ artifact: { path: "schema.proto", symbol: "Service" }, codeSnapshot }).status,
        "unverifiable",
    )
})

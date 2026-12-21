import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { verify } from "../../dist/index.js"

const diagram = (body) => `\n\n\`\`\`mermaid\nflowchart LR\n${body}\n\`\`\`\n`
const top = `%% id: public
%% kind: structure
%% box: A owner=TASK-1 scope=view responsibility=caller
%% box: B owner=TASK-2 scope=workspace responsibility=storage writes=Items
%% ports: A completeness=complete
%% ports: B completeness=complete
%% port: A.read mode=requires type=Read.v1 required=true
%% port: B.read mode=provides type=Read.v1 required=true
%% edge-ports: from=A to=B style=solid label=calls from_port=read to_port=read
A -->|calls| B`
const caller = `%% id: caller
%% kind: structure
%% expands: A
%% member: Send owner=A
%% port: Send.read mode=requires type=Read.v1 required=true
%% delegates: A.read to=Send.read
%% edge-ports: from=Send to=B style=solid label=calls from_port=read to_port=read
Send -->|calls| B`
const callee = `%% id: storage
%% kind: structure
%% expands: B
%% member: Read owner=B writes=Items
%% port: Read.read mode=provides type=Read.v1 required=true
%% delegates: B.read to=Read.read
Read`
function fixture(t, changes = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "Verifier-V2-"))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const write = (file, data) => fs.writeFileSync(path.join(dir, file), data)
    const local = path.relative(process.cwd(), dir).replaceAll("\\", "/")
    write(
        "spec.md",
        "# WS-1 Architecture\n\nArchitecture-Mode: diagram-driven-v2\n\nArrow labels are normative: `calls`, `result`, `holds`.\n- WS-1/AC-1: read\n" +
            diagram(changes.top ?? top) +
            (changes.flow ?? ""),
    )
    write(
        "plan.md",
        "| Task | Goal Contract | Depends On | Execution Mode | Integration |\n|---|---|---|---|---|\n| TASK-1 | goals.yaml | [TASK-2] | serial | entry |\n| TASK-2 | goals.yaml | [] | serial | storage |\n",
    )
    write("a.ts", changes.source ?? 'import { read } from "./b.js"\nexport function send() { return read() }')
    write("b.ts", changes.receiver ?? "export function read() { return 17 }")
    for (const [id, part, node, file, symbol] of [
        [1, changes.caller ?? caller, "Send", "a", "send"],
        [2, changes.callee ?? callee, "Read", "b", "read"],
    ]) {
        const task = `tasks/TASK-${id}`
        fs.mkdirSync(path.join(dir, task), { recursive: true })
        write(
            `${task}/goals.yaml`,
            `schema_version: 2\nid: TASK-${id}\nacceptance: [WS-1/AC-1]\nowns: [${local}/${file}.ts]\nrequired_verification:\n  VER-${id}: {required_result: passed, claim: Read value}\n`,
        )
        write(
            `${task}/progress.md`,
            `---\nstatus: completed\nverification:\n  - {check: VER-${id}, result: passed, conclusion: Observed 17}\n${changes.failure && id === 1 ? "  - {check: VER-1, result: failed, conclusion: Wrong value}\n" : ""}---\n`,
        )
        const body = diagram(
            `${part}\n%% bind: ${node} path=${local}/${file}.ts symbol=${symbol}\n${id === 1 ? (changes.bind?.replaceAll("ROOT", local) ?? "") : ""}`,
        )
        write(`${task}/plan.md`, body)
        if (!changes.omit || id !== 2) write(`${task}/spec.md`, body)
    }
    return (options = {}) => verify({ workstream: dir, stage: "refinement", strict: true, ...options })
}

const mutations = [
    ["deleted delegation", { callee: callee.replace("%% delegates: B.read to=Read.read", "") }, "REF-003"],
    ["same type, swapped identity", { callee: callee.replaceAll("Read.read", "Read.other") }, "REF-004"],
    ["type version changed", { caller: caller.replace("Read.v1", "Read.v2") }, "REF-004"],
    ["missing edge", { caller: caller.split("%% edge-ports")[0] + "Send" }, "REF-008"],
    [
        "private return through another task",
        { callee: `${callee}\n%% member: X owner=B\n%% local-only: X\nRead -->|calls| X\nX -->|calls| A` },
        "boundary-cycle",
    ],
    ["reverse control hidden as fact", { callee: `${callee}\nRead -.->|calls| A` }, "BOX-007"],
    ["internal cycle", { callee: `${callee}\n%% member: X owner=B\nRead -->|calls| X\nX -->|calls| Read` }, "local-cycle"],
    ["dual writer", { top: top.replace("responsibility=caller", "responsibility=caller writes=Items") }, "BOX-002"],
    ["direction", { top: top.replace("mode=provides", "mode=requires") }, "BOX-006"],
    ["lost owner", { callee: callee.replace("writes=Items", "") }, "REF-007"],
    ["exitless flow", { flow: diagram("%% id: flow\n%% kind: flow\nTry -->|retry| Try") }, "flow-exit"],
]
for (const [title, change, rule] of mutations)
    test(`v2 detects ${title}`, async (t) => {
        const report = await fixture(t, change)()
        assert.equal(report.exitCode, 1, JSON.stringify(report.findings))
        assert.ok(
            report.findings.some((f) => f.rule === rule && f.severity === "VIOLATION"),
            JSON.stringify(report.findings),
        )
    })

test("local selection retains the return path across both specs without claiming global coverage", async (t) => {
    const run = fixture(t, mutations[4][1])
    const result = await run({ scope: "box:A", strict: false })
    const finding = result.findings.find((f) => f.rule === "boundary-cycle")
    assert.ok(finding.related.some((at) => at.file !== finding.file))
    assert.equal(result.coverage.complete, false)
})

test("opaque design is valid, missing Task spec never borrows plan topology", async (t) => {
    const run = fixture(t, { omit: true })
    assert.equal((await run({ stage: "design" })).stageGate, "PASS")
    const result = await run()
    assert.equal(result.exitCode, 1)
    assert.equal(result.coverage.boxes.proven, 1)
    assert.equal(result.views.unknown.length, 1)
})

test("expanded cycle carries the full private path and both Task locations", async (t) => {
    const run = fixture(t, {
        top:
            top +
            `
%% port: A.back mode=provides type=Read.v1 required=false
%% port: B.back mode=requires type=Read.v1 required=false`,
        caller:
            caller +
            `
%% port: Send.back mode=provides type=Read.v1 required=false
%% delegates: A.back to=Send.back`,
        callee:
            callee +
            `
%% member: Relay owner=B
%% port: Relay.back mode=requires type=Read.v1 required=false
%% delegates: B.back to=Relay.back
%% edge-ports: from=Relay to=A style=solid label=calls from_port=back to_port=back
Read -->|calls| Relay
Relay -->|calls| A`,
    })
    const result = await run({ scope: "expanded", strict: false })
    const cycle = result.findings.find((f) => f.rule === "expanded-cycle")
    assert.match(cycle.message, /A\/Send -> B\/Read -> B\/Relay -> A\/Send/)
    assert.deepEqual(new Set([cycle, ...cycle.related].map((item) => item.task).filter(Boolean)), new Set(["TASK-1", "TASK-2"]))
    assert.equal(result.views.extra.length, 1)
})

test("an unexported receiver is not a connection even when the caller names it", async (t) => {
    const run = fixture(t, { receiver: "function read() { return 17 }" })
    const report = await run({ stage: "acceptance" })
    assert.equal(report.coverage.wiring.proven, 0)
    assert.equal(report.exitCode, 1)
})

test("real calls, CLI-independent structured evidence and narrow scope", async (t) => {
    const run = fixture(t)
    const result = await run({ stage: "acceptance" })
    assert.equal(result.verdict, "conformant", JSON.stringify(result.findings))
    assert.deepEqual(
        result.views.expanded.map((e) => [e.from, e.to]),
        [["A/Send", "B/Read"]],
    )
    assert.equal(result.evidence.proofs[0].level, "E3")
    assert.equal(result.evidence.metrics.boxes[1].ca, 1)
    assert.equal(result.evidence.metrics.boxes[0].instability, 1)
    for (const scope of ["task:TASK-2", "box:B", "expanded", "cross-task", "metrics", "refinement:A", "code-conformance"]) {
        const partial = await run({ scope, strict: false })
        assert.equal(partial.coverage.complete, false)
        assert.equal(partial.exitCode, 0, JSON.stringify(partial.findings))
    }
    assert.equal((await run({ selfTest: false })).exitCode, 1)
})

test("a behavior result cannot double as a fault injection receipt", async (t) => {
    const proof = "\n%% proof: calls from=Send to=B kind=call level=E5"
    const run = fixture(t, {
        top: top + proof.replace("from=Send", "from=A"),
        caller: caller + proof + " check=VER-1 fault=VER-1",
    })
    const report = await run()
    assert.equal(report.exitCode, 1)
    assert.ok(report.findings.some((f) => f.rule === "REF-009"))
})

test("mixed-case paths use the same evidence identity at both ends of a declared import", async (t) => {
    const proof = "\n%% proof: calls from=Send to=B kind=direct_import"
    const run = fixture(t, { top: top + proof.replace("from=Send", "from=A"), caller: caller + proof })
    const result = await run({ stage: "implementation" })
    assert.equal(result.exitCode, 0, JSON.stringify(result.findings))
    assert.equal(result.evidence.proofs[0].level, "E2")
})

test("a shared import cannot prove a different function or make a reference a call", async (t) => {
    const run = fixture(t, {
        source: 'import {read} from "./b.js"\nexport function send(){ return read }\nexport function other(){ return read() }',
        caller: caller + "\n%% member: Other owner=A\nOther",
        bind: "%% bind: Other path=ROOT/a.ts symbol=other",
    })
    const report = await run({ stage: "implementation" })
    assert.ok(report.findings.some((f) => f.rule === "unexpected-dependency" && f.message.includes("A/Other")))
    assert.ok(report.findings.some((f) => f.rule === "wiring"))
    assert.equal(report.coverage.wiring.proven, 0)
})

test("latest failed behavior supersedes older green and tools outrank violations", async (t) => {
    const result = await fixture(t, { failure: true })({ stage: "acceptance" })
    assert.equal(result.exitCode, 1)
    assert.equal(result.coverage.behavior.proven, 1)
    assert.ok(result.findings.some((f) => f.rule === "latest-verification"))
    const broken = await fixture(t, { ...mutations[0][1], caller: caller + "\n%% unsupported: typo" })()
    assert.equal(broken.exitCode, 2)
    assert.ok(broken.counts.blocking > 0)
})

test("a shared logger cannot manufacture business cohesion", async (t) => {
    const result = await fixture(t, {
        callee: `${callee}\n%% member: Log owner=B role=infrastructure\n%% member: Job owner=B\nRead -->|calls| Log\nJob -->|calls| Log`,
    })()
    const groups = result.evidence.metrics.boxes[1].cohesion
    assert.equal(groups.raw.components.length, 1)
    assert.deepEqual(groups.business.components, [["Job"], ["Read"]])
    assert.equal(result.counts.warning, 1)
    assert.equal(result.stageGate, "PASS")
})

const equivalents = [
    {},
    { top: top.replace("A -->|calls| B", "A[Changed] -->|calls| B[Storage]") },
    { top: top.split("\n").reverse().join("\n") },
    { flow: diagram("%% id: flow\n%% kind: flow\nTry -->|retry| Try\nTry -->|cancel| Done") },
]
test("bounded graph corpus records confusion matrix and mutation kills, never treats unknown as pass", async (t) => {
    const matrix = { tp: 0, tn: 0, fp: 0, fn: 0, unknown: 0 }
    for (const [change, bad] of [...equivalents.map((x) => [x, false]), ...mutations.map((m) => [m[1], true])]) {
        const report = await fixture(t, change)({ selfTest: false, strict: false })
        if (report.counts.tooling || report.counts.unverifiable || report.counts.pending) matrix.unknown++
        else if (report.counts.blocking) matrix[bad ? "tp" : "fp"]++
        else matrix[bad ? "fn" : "tn"]++
    }
    const { tp, tn, fp, fn, unknown } = matrix
    t.diagnostic(
        JSON.stringify({
            matrix,
            precision: tp / (tp + fp),
            recall: tp / mutations.length,
            fpr: fp / equivalents.length,
            fnr: fn / mutations.length,
            mutation: tp / mutations.length,
            unknown: unknown / (mutations.length + equivalents.length),
        }),
    )
    assert.deepEqual(matrix, { tp: mutations.length, tn: equivalents.length, fp: 0, fn: 0, unknown: 0 })
})

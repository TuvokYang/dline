import assert from "node:assert/strict"
import test from "node:test"
import { parseFlowchart } from "../../dist/lib/mermaid-parse.js"

const parse = (lines) => parseFlowchart(["flowchart LR", ...lines], { file: "plan.md", firstLine: 1 })
const rules = (parsed) => parsed.diagram.annotationFindings.map((entry) => entry.rule).sort()

test("block declarations materialize artifact, refined and retired records", () => {
    const parsed = parse([
        "    %% artifact: Service",
        "    %%+ role: declaration",
        "    %%+ path: src/service.ts",
        "    %%+ symbol: Service",
        "    %% refined: Service",
        "    %%+ value: false",
        "    %% retired: Legacy",
        "    %%+ path: src/legacy",
        "    %%+ scope: src/app",
        "    %%+ scope: src/shared",
        "    %%+ expect: absent",
        "    %%+ owner: TASK-1",
        "    %%+ reason: 迁移完成，旧模块整体退役",
        "    Service[Service] -->|hands| Ready[Ready]",
    ])
    assert.deepEqual(parsed.problems, [])
    assert.deepEqual(rules(parsed), [])
    assert.equal(parsed.diagram.artifacts.get("Service")[0].symbol, "Service")
    assert.equal(parsed.diagram.refined.get("Service").value, false)
    assert.equal(parsed.diagram.retired.length, 1)
    assert.deepEqual(parsed.diagram.retired[0].scopes, ["src/app", "src/shared"])
    assert.equal(parsed.diagram.retired[0].expect, "absent")
    assert.equal(parsed.diagram.retired[0].owner, "TASK-1")
    assert.equal(parsed.diagram.retired[0].reason, "迁移完成，旧模块整体退役")
})

test("a continuation line outside a block is reported instead of being attached", () => {
    const parsed = parse([
        "    %%+ path: src/orphan",
        "    %% artifact: Service",
        "    %%+ role: declaration",
        "    %%+ path: src/service.ts",
        "    %%+ path: src/other.ts",
        "    %%+ colour: blue",
        "    %% refined: Service",
        "    %%+ value: true",
        "    Service[Service] -->|hands| Ready[Ready]",
    ])
    assert.deepEqual(rules(parsed), ["block-field-duplicate", "block-field-unknown", "block-orphan"])
    assert.equal(parsed.diagram.artifacts.get("Service")[0].path, "src/service.ts")
})

test("a retired block reports every missing required field", () => {
    const parsed = parse(["    %% retired: Legacy", "    %%+ path: src/legacy", "    Service[Service] -->|hands| Ready[Ready]"])
    assert.deepEqual(rules(parsed), ["block-field-missing", "block-field-missing", "block-field-missing"])
})

test("an artifact on a drawn node without a refined block is reported", () => {
    const parsed = parse([
        "    %% artifact: Service",
        "    %%+ role: declaration",
        "    %%+ path: src/service.ts",
        "    Service[Service] -->|hands| Ready[Ready]",
    ])
    assert.deepEqual(rules(parsed), ["refined-missing"])
})

test("a refined value other than true or false is rejected", () => {
    const parsed = parse(["    %% refined: Service", "    %%+ value: yes", "    Service[Service] -->|hands| Ready[Ready]"])
    assert.deepEqual(rules(parsed), ["refined-value-invalid"])
})

test("a retired expectation outside present or absent is rejected", () => {
    const parsed = parse([
        "    %% retired: Legacy",
        "    %%+ path: src/legacy",
        "    %%+ scope: src/app",
        "    %%+ expect: removed",
        "    %%+ owner: TASK-1",
        "    Service[Service] -->|hands| Ready[Ready]",
    ])
    assert.deepEqual(rules(parsed), ["retired-expect-invalid"])
})

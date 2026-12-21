import fs from "node:fs"
import path from "node:path"
import { checkTaskGraph } from "./lib/checks-task-graph.js"
import { findCycles } from "./lib/graph.js"
import { extractMermaidBlocks, parseFlowchart } from "./lib/mermaid-parse.js"
import { readPlanGraph, readTasks } from "./lib/task-model.js"
import { readLabelVocabulary } from "./lib/ws-model.js"
import {
    type Contracts,
    type Emit,
    type Link,
    type Location,
    type Options,
    type Port,
    portKey,
    type Task,
    type View,
} from "./model.js"

interface Block {
    file: string
    firstLine: number
    lines: string[]
}
interface RawGraph {
    id: string
    kind: string
    ignored: boolean
    nodes: Map<string, { line: number }>
    edges: Link[]
    cycleAllowed: View["exceptions"]
    portContracts: {
        ports: Map<string, Map<string, Port>>
        inventories: Map<string, { completeness: string }>
        annotationErrors: { rule: string; message: string; line: number; severity: string }[]
        edgeAnnotations: { selector: Link; line: number; fromPort: string; toPort: string }[]
    }
}
const fields: Record<string, string[]> = {
    box: ["owner", "scope", "responsibility", "writes"],
    member: ["owner", "writes", "role", "capability", "shares", "resource"],
    delegates: ["to"],
    bind: ["path", "symbol"],
    proof: ["from", "to", "kind", "level", "check", "fault", "contract", "assembly", "service", "method", "obligations"],
}
const meta = new Set(["id", "kind", "expands", "ports", "port", "edge-ports", "cycle", "local-only", "note", "answers"])
const idPattern = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/
function attributes(text: string, kind: string, at: Location, emit: Emit) {
    const attrs: Record<string, string> = Object.create(null)
    let rest = text.trim()
    while (rest) {
        const pair = /^(\w+)=(?:"([^"]+)"|([^\s"]+))(?=\s|$)/.exec(rest)
        if (!pair || !fields[kind].includes(pair[1]) || Object.hasOwn(attrs, pair[1])) {
            emit(at, "annotation", `Invalid or repeated ${kind} attribute: ${rest}`, "TOOL_ERROR")
            break
        }
        attrs[pair[1]] = pair[2] ?? pair[3]
        rest = rest.slice(pair[0].length).trimStart()
    }
    return attrs
}
function view(at: Location): View {
    return {
        ...at,
        units: new Map(),
        bindings: new Map(),
        delegates: new Map(),
        ports: new Map(),
        completeness: new Map(),
        edges: [],
        exceptions: [],
    }
}
function unique<T extends Location>(map: Map<string, T>, id: string, value: T, emit: Emit) {
    const old = map.get(id)
    if (!old) map.set(id, value)
    else emit(value, "duplicate-identity", `Repeated identity: ${id}`, "VIOLATION", [old])
}

function readBlock(block: Block, model: Contracts, ids: Set<string>, emit: Emit, task?: string) {
    const parsed = parseFlowchart(block.lines, { file: block.file, firstLine: block.firstLine })
    const raw: RawGraph = parsed.diagram
    const headers = block.lines.flatMap((line, i) => {
        const match = /^\s*%%\s*([\w-]+):\s*(\S+)?(.*)$/.exec(line)
        return match ? [{ kind: match[1], id: match[2] ?? "", tail: match[3], line: block.firstLine + i }] : []
    })
    const parents = headers.filter((h) => h.kind === "expands")
    const box = parents[0]?.id
    const at = { file: block.file, line: block.firstLine, box, task }
    for (const p of parsed.problems) emit({ ...at, line: p.line }, "mermaid", p.message, "TOOL_ERROR")
    if (!raw.id || ids.has(raw.id) || headers.filter((h) => h.kind === "id").length !== 1)
        emit(at, "diagram-id", "Expected one unique diagram id")
    ids.add(raw.id)
    if (raw.ignored || headers.filter((h) => h.kind === "kind").length !== 1 || !["flow", "structure"].includes(raw.kind)) {
        emit(at, "diagram-kind", "Each v2 diagram requires a checked structure or flow kind")
        return
    }
    if (raw.kind === "flow") {
        const steps = raw.edges.filter((edge) => edge.style === "solid")
        for (const cycle of findCycles([...raw.nodes.keys()], steps).components) {
            if (!steps.some((edge) => cycle.includes(edge.from) && !cycle.includes(edge.to)))
                emit(at, "flow-exit", `Loop lacks an exit: ${cycle.join(", ")}`)
        }
        if (headers.some((h) => fields[h.kind] || h.kind === "edge-ports"))
            emit(at, "flow-contract", "Flow cannot supply structure evidence")
        return
    }
    if (task ? parents.length !== 1 || !box : parents.length !== 0) {
        emit(at, "REF-001", "Only a Task structure must expand exactly one box")
        return
    }
    for (const [i, line] of block.lines.entries()) {
        if (/^\s*%%\s*(?:box|member|delegates|bind|proof|edge-ports|port|ports|expands)\b(?!:)/.test(line)) {
            emit({ ...at, line: block.firstLine + i }, "annotation", "Malformed structure annotation", "TOOL_ERROR")
        }
    }
    let target = model.top
    if (box) {
        const parent = model.top.units.get(box)
        if (!parent || parent.owner !== task) emit(at, "REF-001", `${task} cannot expand ${box}`)
        target = model.parts.get(box) ?? view(at)
        if (target.task !== task) emit(at, "REF-010", `${box} already belongs to ${target.task}`)
        model.parts.set(box, target)
    }
    const edges = raw.edges.map((edge) => ({ ...edge, ...at, line: edge.line }))
    for (const header of headers) {
        const { kind, id, tail, line } = header
        const loc = { ...at, line }
        if (meta.has(kind)) continue
        if (!Object.hasOwn(fields, kind)) {
            emit(loc, "annotation", `Unknown v2 annotation: ${kind}`, "TOOL_ERROR")
            continue
        }
        const attrs = attributes(tail, kind, loc, emit)
        if (kind === "box" || kind === "member") {
            if (!idPattern.test(id) || !raw.nodes.has(id) || kind !== (task ? "member" : "box"))
                emit(loc, "BOX-001", `Invalid ${kind}: ${id}`)
            if (!attrs.owner || (box && attrs.owner !== box) || (!box && !/^(TASK-\d+|external)$/.test(attrs.owner)))
                emit(loc, "REF-002", `${id} must declare its direct owner`)
            if (!task && (!attrs.scope || !attrs.responsibility)) emit(loc, "BOX-009", `${id} lacks scope or responsibility`)
            unique(target.units, id, { ...loc, id, owner: attrs.owner, ...attrs }, emit)
        } else if (kind === "bind") {
            if (!box || !attrs.path || !attrs.symbol || !raw.nodes.has(id)) emit(loc, "binding", `Invalid member binding ${id}`)
            else unique(target.bindings, id, { ...loc, path: attrs.path, symbol: attrs.symbol }, emit)
        } else if (kind === "delegates") {
            if (!box || !id.startsWith(`${box}.`) || !attrs.to) emit(loc, "REF-003", `Invalid delegation ${id}`)
            else unique(target.delegates, id, { ...loc, to: attrs.to }, emit)
        } else if (kind === "proof") {
            const found = edges.filter((edge) => edge.from === attrs.from && edge.to === attrs.to && edge.label === id)
            if (found.length !== 1 || found[0].proof || !attrs.kind)
                emit(loc, "proof-selector", `Expected one undecorated edge ${id}`)
            else {
                const { from: _from, to: _to, ...proof } = attrs
                found[0].proof = { ...loc, ...proof, kind: attrs.kind }
                if (attrs.level && !/^E[2-5]$/.test(attrs.level)) emit(loc, "level", `Invalid level ${attrs.level}`)
                if (task && (attrs.obligations || ["E4", "E5"].includes(attrs.level)) && !attrs.check)
                    emit(loc, "REF-009", `Missing proof check on ${id}`)
                if (
                    task &&
                    attrs.level === "E5" &&
                    (!attrs.fault || attrs.fault === attrs.check || !model.tasks.get(task)?.requiredVerification.has(attrs.fault))
                ) {
                    emit(loc, "REF-009", `E5 requires a distinct required fault check on ${id}`)
                }
            }
        }
    }
    const ports = raw.portContracts
    for (const p of ports.annotationErrors)
        emit({ ...at, line: p.line }, p.rule, p.message, p.severity === "unverifiable" ? "UNVERIFIED" : "VIOLATION")
    for (const [node, inventory] of ports.inventories) {
        if (!raw.nodes.has(node) || target.completeness.has(node)) emit(at, "BOX-010", `Unknown or repeated inventory: ${node}`)
        target.completeness.set(node, inventory.completeness)
    }
    for (const [node, entries] of ports.ports) {
        if (!raw.nodes.has(node)) emit(at, "BOX-004", `Port for undrawn node: ${node}`)
        for (const [id, port] of entries) unique(target.ports, portKey(node, id), { ...at, ...port }, emit)
    }
    for (const { selector, line, fromPort, toPort } of ports.edgeAnnotations) {
        const matches = edges.filter(
            (edge) =>
                edge.from === selector.from &&
                edge.to === selector.to &&
                edge.style === selector.style &&
                edge.label === selector.label,
        )
        if (matches.length !== 1 || matches[0].source)
            emit({ ...at, line }, "BOX-004", "An edge-ports selector must identify one undecorated edge")
        else Object.assign(matches[0], { source: fromPort, target: toPort })
    }
    for (const [id, node] of raw.nodes) {
        if (!target.units.has(id) && !model.top.units.has(id))
            emit({ ...at, line: node.line }, "BOX-001", `Undeclared node ${id}`)
        if (box && target.units.has(id) && model.top.units.has(id)) emit(at, "REF-002", `Member shadows a box: ${id}`)
    }
    target.exceptions.push(...raw.cycleAllowed.map((item) => ({ ...at, ...item })))
    target.edges.push(...edges)
}

export function readContracts(options: Options, spec: string, emit: Emit): Contracts {
    const root = path.resolve(options.workstream)
    const file = path.join(root, "spec.md")
    const at = { file, line: 1 }
    const ids = new Set<string>()
    const model: Contracts = {
        top: view(at),
        parts: new Map(),
        tasks: new Map(),
        selected: new Set(),
        ac: [...new Set([...spec.matchAll(/^\s*-\s+(WS-\d+\/AC-[\w-]+)/gm)].map((m) => m[1]))],
        labels: readLabelVocabulary(spec) ?? new Set<string>(),
    }
    const blocks: Block[] = extractMermaidBlocks(spec, file)
    for (const block of blocks) readBlock(block, model, ids, emit)
    if (!model.top.units.size || !model.labels.size) emit(at, "BOX-009", "Missing top-level boxes or normative arrow labels")
    const [scope, name] = options.scope.split(":")
    const topOnly = scope === "workstream" || options.stage === "design"
    if (!topOnly) {
        const plan = path.join(root, "plan.md")
        const dag = readPlanGraph(fs.existsSync(plan) ? fs.readFileSync(plan, "utf8") : "")
        if (dag.error) emit({ file: plan, line: 1 }, "task-graph", dag.error, "UNVERIFIED")
        for (const p of checkTaskGraph(dag, plan)) emit({ file: plan, line: p.line ?? 1 }, p.rule, p.message)
        const loaded = readTasks(root, false)
        for (const p of loaded.problems) emit({ file: p.file, line: 1 }, "task-record", p.message, "TOOL_ERROR")
        for (const [id, record] of loaded.tasks) {
            const task: Task = { ...record, file: record.progressPath ?? record.dir, line: record.statusLine ?? 1, task: id }
            model.tasks.set(id, task)
            if (!dag.tasks.some((row) => row.id === id)) emit(task, "task-graph", `No Task Graph row for ${id}`)
            const source = path.join(record.dir, "spec.md")
            if (!fs.existsSync(source)) {
                emit(
                    task,
                    "task-spec",
                    `${id} lacks spec.md; plan.md cannot supply topology`,
                    task.status === "completed" ? "VIOLATION" : "PENDING",
                )
                continue
            }
            const diagrams: Block[] = extractMermaidBlocks(fs.readFileSync(source, "utf8"), source)
            for (const block of diagrams) readBlock(block, model, ids, emit, id)
            if (![...model.parts.values()].some((part) => part.task === id))
                emit(task, "REF-001", `No structure expands a box for ${id}`)
        }
        for (const row of dag.tasks)
            if (!model.tasks.has(row.id))
                emit({ file: plan, line: row.line }, "task-record", `Missing Task ${row.id}`, "UNVERIFIED")
    }
    for (const unit of model.top.units.values()) {
        if (unit.owner === "external") continue
        if (!topOnly && !model.tasks.has(unit.owner)) emit(unit, "BOX-001", `Unknown owner ${unit.owner}`)
        if (scope === "task" ? unit.owner === name : name ? unit.id === name : true) model.selected.add(unit.id)
    }
    if (name && !model.selected.size) emit(at, "scope", `No owned box matches ${options.scope}`, "TOOL_ERROR")
    return model
}

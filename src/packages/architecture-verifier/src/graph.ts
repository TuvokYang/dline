import { cyclePath, findCycles } from "./lib/graph.js"
import {
    type Contracts,
    describe,
    type Emit,
    identity,
    type Link,
    type Location,
    location,
    portKey,
    tally,
    type View,
} from "./model.js"

const scopeOrder = ["request", "task", "view", "workspace", "process"]
const solid = (edge: Link) => edge.style === "solid" && !(edge.label === "type" && edge.proof?.kind === "type")
const ownerOf = (node: string) => node.split("/")[0]
const memberId = (box: string, node: string) => `${box}/${node}`
const setKey = (names: string[]) => [...names].sort().join("|")

export function checkCycles(edges: Link[], emit: Emit, rule: string, view?: View, selected?: Set<string>) {
    const arcs = edges.filter(solid)
    const vertices = [...new Set(arcs.flatMap((edge) => [edge.from, edge.to]))]
    const allowed = new Map<string, Location>()
    for (const item of view?.exceptions ?? []) {
        const key = setKey(item.nodes)
        if (!item.reason?.trim() || !item.owner || allowed.has(key)) emit(item, rule, `Invalid cycle exception: ${key}`)
        else allowed.set(key, item)
    }
    for (const members of findCycles(vertices, arcs).components) {
        if (allowed.delete(setKey(members))) continue
        if (selected && !members.some((id) => selected.has(ownerOf(id)))) continue
        const path = cyclePath(members, arcs)
        const evidence = path.slice(1).flatMap((to, i) => {
            const edge = arcs.find((e) => e.from === path[i] && e.to === to)!
            return [location(edge), ...(edge.origins ?? [])]
        })
        if (evidence.length) emit(evidence[0], rule, `Cycle: ${path.join(" -> ")}`, "VIOLATION", evidence.slice(1))
    }
    for (const [key, at] of allowed) emit(at, rule, `No exact SCC for ${key}`)
}

function validateLabel(model: Contracts, edge: Link, emit: Emit) {
    if (!model.labels.has(edge.label)) emit(edge, "BOX-010", `Unknown edge relation: ${edge.label}`)
    if (edge.proof?.kind === "type" && edge.label !== "type") emit(edge, "BOX-007", "Type references must use the type relation")
    if (edge.proof?.check && edge.task && !model.tasks.get(edge.task)?.requiredVerification.has(edge.proof.check)) {
        emit(edge, "REF-009", `Unknown verification id ${edge.proof.check}`)
    }
    if (edge.style === "dotted" && !/^(fact|result|status|returns|observes|reports)$/.test(edge.label)) {
        emit(edge, "BOX-007", `A dotted edge cannot authorize control: ${describe(edge)}`)
    }
}
function topContracts(model: Contracts, emit: Emit) {
    const { top } = model
    checkCycles(top.edges, emit, "BOX-003", top)
    const writers = new Map<string, string>()
    for (const unit of top.units.values()) {
        if (unit.writes) {
            if (writers.has(unit.writes)) emit(unit, "BOX-002", `${unit.writes} already owned by ${writers.get(unit.writes)}`)
            writers.set(unit.writes, unit.id)
        }
        if (top.completeness.get(unit.id) !== "complete")
            emit(unit, "BOX-005", `Partial or absent inventory for ${unit.id}`, "UNVERIFIED")
    }
    const connected = new Set<string>()
    const seen = new Set<string>()
    for (const edge of top.edges) {
        validateLabel(model, edge, emit)
        const key = identity(edge)
        if (seen.has(key)) emit(edge, "BOX-010", `Duplicate contract ${describe(edge)}`)
        seen.add(key)
        const from = portKey(edge.from, edge.source),
            to = portKey(edge.to, edge.target)
        const a = top.ports.get(from),
            b = top.ports.get(to)
        if (!a || !b) emit(edge, "BOX-004", `Missing endpoint ${describe(edge)}`)
        else if (
            a.type !== b.type ||
            !((a.mode === "out" && b.mode === "in") || (a.mode === "requires" && b.mode === "provides" && edge.style === "solid"))
        ) {
            emit(edge, "BOX-006", `Incompatible contract ${describe(edge)}`)
        } else {
            connected.add(from)
            connected.add(to)
        }
        if (edge.label === "holds") {
            const lifetimes = [edge.from, edge.to].map((id) => scopeOrder.indexOf(top.units.get(id)?.scope ?? ""))
            if (lifetimes.includes(-1)) emit(edge, "BOX-008", "Unordered lifetimes", "UNVERIFIED")
            else if (lifetimes[0] > lifetimes[1]) emit(edge, "BOX-008", `Longer-lived holder: ${describe(edge)}`)
        }
    }
    for (const [key, port] of top.ports)
        if (port.required && !connected.has(key)) emit(port, "BOX-005", `Required port not connected: ${key}`)
    return connected
}

function checkPart(model: Contracts, box: string, part: View, emit: Emit) {
    const parent = model.top.units.get(box)
    const reverse = new Map<string, string>()
    if (part.units.size === 0) emit(part, "REF-002", `Empty refinement: ${box}`)
    const writers = [...part.units.values()].filter((unit) => unit.writes)
    if (parent?.writes && writers.filter((unit) => unit.writes === parent.writes).length !== 1)
        emit(part, "REF-007", `Expected one writer of ${parent.writes}`)
    for (const writer of writers) {
        if (
            writers.some((unit) => unit !== writer && unit.writes === writer.writes) ||
            [...model.top.units.values()].some((unit) => unit.id !== box && unit.writes === writer.writes)
        ) {
            emit(writer, "REF-007", `Split or foreign authority: ${writer.writes}`)
        }
    }
    for (const [key, delegation] of part.delegates) {
        const port = model.top.ports.get(key),
            child = part.ports.get(delegation.to)
        if (!port || port.nodeId !== box || !child || !part.units.has(child.nodeId))
            emit(delegation, "REF-003", `Unknown endpoint ${key} => ${delegation.to}`)
        else if (
            child.id !== port.id ||
            port.type !== child.type ||
            port.required !== child.required ||
            port.mode !== child.mode ||
            reverse.has(delegation.to)
        ) {
            emit(delegation, "REF-004", `Port identity or contract changed: ${key} => ${delegation.to}`)
        } else reverse.set(delegation.to, port.id)
    }
    for (const [key, port] of model.top.ports) {
        if (port.nodeId === box && port.required && !part.delegates.has(key)) emit(part, "REF-003", `Missing delegation: ${key}`)
    }
    for (const [key, port] of part.ports) if (!reverse.has(key)) emit(port, "REF-005", `Port without a parent contract: ${key}`)
    for (const [id, binding] of part.bindings) if (!part.units.has(id)) emit(binding, "REF-002", `Binding on non-member ${id}`)
    const internal = part.edges.filter((e) => part.units.has(e.from) && part.units.has(e.to))
    checkCycles(internal, emit, "local-cycle", part)
    // A provided capability must be able to reach its assigned outgoing dependencies.
    const starts = new Set<string>()
    for (const [key, port] of part.ports) if (reverse.has(key) && ["provides", "in"].includes(port.mode)) starts.add(port.nodeId)
    if (starts.size) {
        for (const current of starts) for (const edge of internal) if (edge.from === current && solid(edge)) starts.add(edge.to)
        for (const edge of part.edges)
            if (!part.units.has(edge.to) && solid(edge) && !starts.has(edge.from)) {
                emit(edge, "REF-008", `No internal control path reaches ${box}/${edge.from}`)
            }
    }
    return reverse
}

export function compose(model: Contracts, emit: Emit, topOnly = false) {
    const { top, parts, selected } = model
    const connected = topContracts(model, emit)
    const expanded: Link[] = [],
        folded: Link[] = [],
        extra: Link[] = [],
        missing: Link[] = [],
        unknown: Link[] = [],
        matched: Link[] = []
    const delegated = new Set<string>()
    const required = [...top.ports.entries()].filter(([, port]) => port.required)
    const requiredEdges = top.edges.filter(
        (e) => top.ports.get(portKey(e.from, e.source))?.required || top.ports.get(portKey(e.to, e.target))?.required,
    )
    const relevant = (e: Link) => selected.has(e.from) || selected.has(e.to)
    for (const box of selected) {
        if (!parts.has(box)) emit(top.units.get(box)!, "REF-001", `Not yet expanded: ${box}`, "PENDING")
    }
    for (const [box, part] of parts) {
        const local: Emit = (at, rule, message, severity, related) => {
            if (selected.has(box)) emit(at, rule, message, severity, related)
        }
        const reverse = checkPart(model, box, part, local)
        for (const id of reverse.values()) delegated.add(portKey(box, id))
        for (const edge of part.edges) {
            validateLabel(model, edge, local)
            const from = part.units.has(edge.from),
                to = part.units.has(edge.to)
            if (from && to) {
                expanded.push({ ...edge, from: memberId(box, edge.from), to: memberId(box, edge.to) })
                continue
            }
            if (!from || !top.units.has(edge.to) || edge.to === box) {
                emit(edge, "REF-006", `Only the caller may declare an outgoing crossing: ${describe(edge)}`)
                continue
            }
            const source = reverse.get(portKey(edge.from, edge.source))
            const crossing = { ...edge, from: box, source }
            folded.push(crossing)
            const contract = top.edges.find((candidate) => identity(candidate) === identity(crossing))
            const destination = portKey(edge.to, edge.target)
            const receiver = parts.get(edge.to)?.delegates.get(destination)
            if (!source || !contract) {
                extra.push(crossing)
                if (relevant(crossing)) emit(edge, "REF-006", `Unauthorized crossing: ${box}/${describe(edge)}`)
            }
            if (contract) {
                const proof = contract.proof
                if (
                    (proof?.kind ?? "call") !== (edge.proof?.kind ?? "call") ||
                    (proof?.level && proof.level !== edge.proof?.level) ||
                    proof?.obligations !== edge.proof?.obligations ||
                    (proof?.check && proof.check !== edge.proof?.check)
                ) {
                    emit(edge, "REF-009", `Changed proof obligations: ${describe(contract)}`)
                }
            }
            const origins = [contract, receiver, part.delegates.get(portKey(box, source))].flatMap((item) =>
                item ? [location(item)] : [],
            )
            // Opaque neighbours are port stubs, never implicit input-to-output paths.
            const endpoint = receiver ? memberId(edge.to, receiver.to.split(".")[0]) : destination
            expanded.push({ ...edge, from: memberId(box, edge.from), to: endpoint, origins })
        }
    }
    for (const contract of requiredEdges) {
        if (!parts.has(contract.from)) {
            unknown.push(contract)
            continue
        }
        const claims = folded.filter((edge) => identity(edge) === identity(contract))
        if (claims.length !== 1) {
            missing.push(contract)
            if (relevant(contract))
                emit(contract, "REF-008", `Expected one realization: ${describe(contract)}, found ${claims.length}`)
        } else if (!delegated.has(portKey(contract.to, contract.target)) && top.units.get(contract.to)?.owner !== "external") {
            const realized = parts.has(contract.to)
            if (realized) missing.push(contract)
            else unknown.push(contract)
            if (relevant(contract))
                emit(
                    contract,
                    "REF-008",
                    `Receiver ${realized ? "invalid" : "pending"}: ${describe(contract)}`,
                    realized ? "VIOLATION" : "PENDING",
                )
        } else matched.push(contract)
    }
    if (!topOnly) {
        // Check changed external dependencies even if an illegal edge has no resolvable port.
        checkCycles([...top.edges, ...extra], emit, "boundary-cycle", top, selected)
        const crossBox = expanded.filter((edge) => ownerOf(edge.from) !== ownerOf(edge.to))
        const vertices = [...new Set(expanded.flatMap((e) => [e.from, e.to]))]
        const components = findCycles(vertices, expanded.filter(solid)).components
        for (const component of components) {
            if (!crossBox.some((e) => component.includes(e.from) && component.includes(e.to))) continue
            const slice = expanded.filter((e) => component.includes(e.from) && component.includes(e.to))
            checkCycles(slice, emit, "expanded-cycle", undefined, selected)
        }
    }
    const delegatedRequired = required.filter(([, p]) => selected.has(p.nodeId))
    return {
        expanded,
        folded,
        matched,
        extra,
        missing,
        unknown,
        coverage: {
            boxes: tally(selected.size, [...selected].filter((id) => parts.has(id)).length),
            ports: tally(required.length, required.filter(([key]) => connected.has(key)).length),
            delegations: tally(delegatedRequired.length, delegatedRequired.filter(([key]) => delegated.has(key)).length),
            edges: tally(requiredEdges.filter(relevant).length, matched.filter(relevant).length),
        },
    }
}
export type Graph = ReturnType<typeof compose>

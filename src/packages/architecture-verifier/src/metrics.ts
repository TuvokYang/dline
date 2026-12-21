import { topologicalOrder } from "./lib/graph.js"
import { type Contracts, type Emit, type Link, portKey, tally, type View } from "./model.js"

function reachable(id: string, edges: Link[], backwards = false) {
    const seen = new Set([id])
    for (const node of seen)
        for (const edge of edges) {
            if ((backwards ? edge.to : edge.from) === node) seen.add(backwards ? edge.from : edge.to)
        }
    seen.delete(id)
    return [...seen].sort()
}

function cohesion(view: View, business: boolean) {
    const units = [...view.units.values()].filter((unit) => !business || unit.role !== "infrastructure")
    const neighbors = new Map(units.map((unit) => [unit.id, new Set<string>()]))
    const connect = (a: string, b: string) => {
        if (a !== b && neighbors.has(a) && neighbors.has(b)) {
            neighbors.get(a)!.add(b)
            neighbors.get(b)!.add(a)
        }
    }
    const reasons = new Map<string, string[]>()
    for (const edge of view.edges) connect(edge.from, edge.to)
    for (const unit of units) {
        for (const key of ["capability", "resource", "shares"] as const) {
            const value = unit[key]
            if (!value) continue
            const name = `${key}:${value}`
            const group = reasons.get(name) ?? []
            for (const other of group) connect(unit.id, other)
            group.push(unit.id)
            reasons.set(name, group)
        }
    }
    function groups(removed?: string) {
        const remaining = new Set(neighbors.keys())
        if (removed) remaining.delete(removed)
        const result: string[][] = []
        for (const node of remaining) {
            const component = new Set([node])
            for (const item of component) {
                remaining.delete(item)
                for (const next of neighbors.get(item)!) if (remaining.has(next)) component.add(next)
            }
            result.push([...component].sort())
        }
        return result.sort((a, b) => a[0].localeCompare(b[0]))
    }
    const components = groups()
    const isolated = components.filter((group) => group.length === 1).flat()
    const bridges = [...neighbors.keys()].filter(
        (node) => neighbors.get(node)!.size > 1 && groups(node).length > components.length,
    )
    return {
        components,
        isolated,
        bridges,
        association: tally(units.length, units.length - isolated.length),
        shared: Object.fromEntries(reasons),
    }
}

export function measure({ top, parts, selected }: Contracts, emit: Emit) {
    const edges = top.edges.filter((edge) => edge.style === "solid" && edge.proof?.kind !== "type")
    const sorted = topologicalOrder([...top.units.keys()], edges)
    const depths = new Map<string, number>()
    for (const id of sorted.order) {
        const depth = Math.max(0, ...edges.filter((e) => e.to === id).map((e) => (depths.get(e.from) ?? 0) + 1))
        depths.set(id, depth)
    }
    const boxes = [...top.units.keys()].sort().map((id) => {
        const ca = new Set(edges.filter((edge) => edge.to === id).map((edge) => edge.from)).size
        const ce = new Set(edges.filter((edge) => edge.from === id).map((edge) => edge.to)).size
        const ports = [...top.ports.keys()].filter((key) => key.startsWith(`${id}.`))
        const used = ports.filter((key) =>
            top.edges.some((e) => portKey(e.from, e.source) === key || portKey(e.to, e.target) === key),
        )
        const part = parts.get(id)
        const groups = part && selected.has(id) ? { raw: cohesion(part, false), business: cohesion(part, true) } : null
        if (part && groups && groups.business.components.length > 1)
            emit(
                part,
                "cohesion",
                `${id} has ${groups.business.components.length} business groups; review responsibilities`,
                "RISK",
            )
        return {
            id,
            ca,
            ce,
            instability: ca + ce ? ce / (ca + ce) : null,
            dependsOn: reachable(id, edges),
            affects: reachable(id, edges, true),
            ports: tally(ports.length, used.length),
            internalEdges: part?.edges.filter((e) => part.units.has(e.to)).length ?? null,
            externalEdges: part?.edges.filter((e) => !part.units.has(e.to)).length ?? null,
            cohesion: groups,
        }
    })
    return { boxes, maxDepth: sorted.unordered.length ? null : Math.max(0, ...depths.values()) }
}

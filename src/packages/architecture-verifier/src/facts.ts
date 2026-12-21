import fs from "node:fs"
import path from "node:path"
import { checkCycles, type Graph } from "./graph.js"
import { canonicalPath, proveEvidenceEdge } from "./lib/checks-code-conformance.js"
import { createCodeFactSnapshot } from "./lib/code-facts.js"
import { walkScript } from "./lib/script-model.js"
import { resolveScriptRegion } from "./lib/script-regions.js"
import { localBinding } from "./lib/script-scopes.js"
import { buildDependencyClosure } from "./lib/tree-sitter-dependencies.js"
import { type Binding, type Contracts, describe, type Emit, type Link, location, recordMatches, tally } from "./model.js"

interface Node {
    type: string
    start: number
    end: number
    line: number
    text: string | null
    fields: Record<string, Node>
    children: Node[]
}
interface Origin {
    state: string
    declarations: { path: string; symbol: string }[]
}
interface ImportBinding {
    local: string
    imported: string
    typeOnly: boolean
    provenance: Origin
    valueProvenance: Origin
}
interface Import {
    importer: string
    line: number
    target: { kind: string; path?: string }
    bindings: ImportBinding[]
}
interface Region extends Binding {
    id: string
    node: Node
}
export interface Use {
    from: string
    to: string
    file: string
    line: number
    kind: "type" | "reference" | "call" | "construct" | "write"
}
const contains = (parent: Node, child: Node) => parent.start <= child.start && child.end <= parent.end
const safePath = (file: string) => {
    const relative = path.relative(process.cwd(), file)
    return !path.isAbsolute(relative) && !relative.startsWith("..") && !relative.split(path.sep).includes(".worktrees")
}

function resolveRegions(bindings: Map<string, Binding>, roots: Map<string, Node>, emit: Emit) {
    const result: Region[] = []
    for (const [id, binding] of bindings) {
        const root = roots.get(binding.path)
        const region = binding.symbol === "*" ? root : resolveScriptRegion(root, { symbol: binding.symbol }).node
        if (!region) {
            emit(binding, "declaration", `Cannot resolve exact region ${binding.path}#${binding.symbol}`, "UNVERIFIED")
            continue
        }
        const previous = result.find((r) => r.path === binding.path && r.node === region)
        if (previous)
            emit(binding, "source-owner", `${id} and ${previous.id} claim one region`, "UNVERIFIED", [location(previous)])
        result.push({ ...binding, id, node: region })
    }
    return result
}

// The narrowest bound declaration owns each use, even inside a shared file or folder.
function usesOf(roots: Map<string, Node>, imports: Import[], regions: Region[], emit: Emit) {
    const uses: Use[] = []
    let unresolved = 0
    for (const [file, root] of roots) {
        const local = regions
            .filter((r) => r.path === file)
            .sort((a, b) => a.node.end - a.node.start - (b.node.end - b.node.start))
        const imported = new Map<string, ImportBinding & { path?: string }>()
        for (const edge of imports.filter((e) => e.importer === file && e.target.kind !== "external")) {
            for (const item of edge.bindings) imported.set(item.local, { ...item, path: edge.target.path })
        }
        for (const { node, ancestors } of walkScript(root) as Iterable<{ node: Node; ancestors: Node[] }>) {
            if (
                !node.text ||
                !["identifier", "type_identifier", "property_identifier", "shorthand_property_identifier"].includes(node.type)
            )
                continue
            const parent = ancestors.at(-1)
            if (!parent || parent.fields.name === node || ancestors.some((a) => a.type === "import_statement")) continue
            const source = local.find((r) => contains(r.node, node))
            if (!source) continue
            const property = parent.type === "member_expression" && parent.fields.property === node
            const value = property ? parent : node
            const caller = property ? ancestors.at(-2) : parent
            const object = property ? parent.fields.object?.text : node.text
            if (!object) continue
            const dependency = imported.get(object)
            if (!property && parent.type === "member_expression" && parent.fields.object === node) continue
            let targetPath = file,
                name = node.text
            if (dependency) {
                if (localBinding(object, ancestors)) continue
                const origin =
                    dependency.typeOnly || node.type === "type_identifier" ? dependency.provenance : dependency.valueProvenance
                if (origin.state !== "resolved" || origin.declarations.length !== 1) {
                    unresolved++
                    const subject = `${dependency.path ?? object}#${dependency.imported}`
                    emit(
                        { ...location(source), file, line: node.line },
                        "unmapped-use",
                        `${source.id} cannot resolve ${subject}: ${origin.state}`,
                        "UNVERIFIED",
                    )
                    continue
                }
                const declaration = origin.declarations[0]
                targetPath = declaration.path
                name = property ? `${declaration.symbol}.${node.text}` : declaration.symbol
            } else if (property) {
                if (object !== "this") continue
                name = `${source.symbol.split(".")[0]}.${node.text}`
            } else {
                const shadow = localBinding(object, ancestors)
                if (shadow && !local.some((r) => r.node === shadow.node)) continue
            }
            const candidates = regions
                .filter(
                    (r) => r.path === targetPath && (r.symbol === name || name.startsWith(`${r.symbol}.`) || r.symbol === "*"),
                )
                .sort((a, b) => b.symbol.length - a.symbol.length)
            const destination = candidates[0]
            if (!destination) {
                if (dependency) {
                    unresolved++
                    emit(
                        { ...location(source), file, line: node.line },
                        "unmapped-use",
                        `${source.id} uses unbound ${targetPath || object}#${name}`,
                        "UNVERIFIED",
                    )
                }
                continue
            }
            if (destination.id === source.id) continue
            const kind =
                dependency?.typeOnly || node.type === "type_identifier"
                    ? "type"
                    : caller?.type === "call_expression" && caller.fields.function === value
                      ? "call"
                      : caller?.type === "new_expression" && caller.children[0] === value
                        ? "construct"
                        : caller?.type.includes("assignment") && caller.fields.left === value
                          ? "write"
                          : "reference"
            uses.push({ from: source.id, to: destination.id, file, line: node.line, kind })
        }
    }
    return { uses, unresolved }
}

export async function inspect(model: Contracts, graph: Graph, emit: Emit) {
    const bindings = new Map<string, Binding>()
    let members = 0
    for (const [box, part] of model.parts) {
        for (const [name, unit] of part.units) {
            members++
            const binding = part.bindings.get(name)
            if (!binding) {
                emit(unit, "binding", `No binding for ${box}/${name}`, "UNVERIFIED")
                continue
            }
            const absolute = path.resolve(binding.path)
            if (!safePath(absolute) || !fs.existsSync(absolute) || !safePath(fs.realpathSync(absolute))) {
                emit(binding, "binding-path", `Missing or out-of-scope source ${binding.path}`, "UNVERIFIED")
                continue
            }
            bindings.set(`${box}/${name}`, { ...binding, path: path.relative(process.cwd(), absolute).replaceAll("\\", "/") })
        }
    }
    const seeds = [...new Set([...bindings.values()].map((b) => b.path))]
    const closure = await buildDependencyClosure({ seeds, followImports: false })
    for (const issue of closure.diagnostics)
        emit(model.top, issue.rule, `${issue.file ?? issue.path ?? ""}: ${issue.message}`, "UNVERIFIED")
    const regions = resolveRegions(bindings, closure.scriptModels, emit)
    const { uses, unresolved } = usesOf(closure.scriptModels, closure.imports, regions, emit)
    const imports = closure.imports.map((item: Import) => ({
        ...item,
        typeOnly: item.bindings.length > 0 && item.bindings.every((b) => b.typeOnly),
    }))
    const rpc = graph.expanded.some((e) => e.proof?.kind === "rpc") ? createCodeFactSnapshot() : null
    const snapshot = { ...closure, imports, protoServices: rpc?.protoServices ?? [] }
    const present = new Set(regions.map((r) => canonicalPath(r.path)))
    const actual: Link[] = []
    for (const use of uses) {
        const intended = graph.expanded.filter((e) => e.from === use.from && e.to === use.to && e.style === "solid")
        if (!intended.some((e) => use.kind === "type" || e.proof?.kind !== "type"))
            emit(use, "unexpected-dependency", `${use.from} -> ${use.to} (${use.kind}) is not authorized`)
        if (use.kind === "write" && !intended.some((e) => e.label === "writes"))
            emit(use, "foreign-write", `Unexpected write to ${use.to}`)
        if (use.kind !== "type") actual.push({ ...use, style: "solid", label: use.kind })
    }
    checkCycles(actual, emit, "source-cycle")
    const proofs = graph.expanded.map((edge) => {
        const from = regions.find((r) => r.id === edge.from),
            to = regions.find((r) => r.id === edge.to)
        const proof = edge.proof
        const kind = proof?.kind ?? "call"
        const evidence = uses.filter((u) => u.from === edge.from && u.to === edge.to)
        const wanted = kind === "direct_import" || kind === "type" ? 2 : 3
        let level = from && to ? 1 : 0
        let reason = "No resolved connection"
        if (from && to) {
            if (kind === "call" || kind === "construct" || kind === "type" || kind === "write") {
                const use = evidence.find((u) => u.kind === kind)
                if (
                    use &&
                    edge.style === "solid" &&
                    graph.expanded.filter((e) => e.from === edge.from && e.to === edge.to).length === 1
                ) {
                    level = wanted
                    reason = `${use.kind} at ${use.file}:${use.line}`
                }
            } else {
                const resolve = (id?: string) => regions.find((r) => r.id === id)
                const result = proveEvidenceEdge({
                    edge: {
                        kind,
                        emit: from,
                        receive: to,
                        contract: resolve(proof?.contract),
                        assembly: resolve(proof?.assembly),
                        rpc: { service: proof?.service, method: proof?.method },
                    },
                    codeSnapshot: snapshot,
                    presentArtifacts: present,
                })
                reason = result.reason
                if (result.proven && (kind !== "direct_import" || edge.style === "solid")) level = wanted
                else if (result.status === "contradicted") emit(edge, "contradiction", `${describe(edge)}: ${reason}`)
            }
        }
        if (level < wanted) emit(edge, "wiring", `${describe(edge)}: ${reason}`, "UNVERIFIED")
        const task = model.tasks.get(edge.task ?? "")
        const fault = Boolean(task && proof?.fault && recordMatches(task, proof.fault))
        const recorded = Boolean(task && proof?.check && recordMatches(task, proof.check) && (proof.level !== "E5" || fault))
        if (proof?.level && !/^E[2-5]$/.test(proof.level)) emit(edge, "level", `Invalid evidence level ${proof.level}`)
        if ((proof?.check || proof?.obligations || ["E4", "E5"].includes(proof?.level ?? "")) && !recorded)
            emit(edge, "behavior", `No current verification for ${describe(edge)}`, "PENDING")
        return {
            edge: describe(edge),
            level: `E${level}`,
            wired: level >= wanted,
            reason,
            recorded,
            check: proof?.check,
            requested: proof?.level,
            fault: proof?.fault,
            faultRecorded: fault,
        }
    })
    return {
        proofs,
        uses,
        coverage: {
            declarations: tally(members, regions.length),
            attribution: tally(uses.length + unresolved, uses.length),
            wiring: tally(proofs.length, proofs.filter((p) => p.wired).length),
            faultChecks: tally(
                proofs.filter((p) => p.requested === "E5").length,
                proofs.filter((p) => p.requested === "E5" && p.faultRecorded).length,
            ),
        },
    }
}

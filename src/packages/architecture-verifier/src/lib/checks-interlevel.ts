// Stage 3 (B1): inter-level refinement from L0 down to L5.
// A finer layer may refine a coarser one, never invent authority, scope or direction.

import { normalizeArchitectureIdentity, resolveArchitectureNode } from "./architecture-identity.js"

const LAYER_ORDER = ["L0", "L1", "L2", "L3", "L4", "L5"]

function layerIndex(layer) {
    const index = LAYER_ORDER.indexOf(layer)
    return index === -1 ? null : index
}

function finding(severity, diagram, subject, rule, message, bind?: string) {
    return {
        severity,
        attribution: "diagram",
        stage: "3",
        file: diagram.file,
        line: subject?.line ?? diagram.line,
        diagram: diagram.answers ?? diagram.layer ?? diagram.file,
        rule,
        message,
        bind,
    }
}

const normalize = normalizeArchitectureIdentity

// Every stage delegates to one identity implementation so Unicode spelling,
// priority and ambiguity have the same meaning throughout the verifier.
export function resolveNode(fineNode, coarseDiagram, fineDiagram = null) {
    return resolveArchitectureNode(fineNode, coarseDiagram, fineDiagram)
}

function hasRefinementPath(fine, sources, targets, style) {
    const wanted = new Set(targets)
    const noteNodes = fine.noteNodes
    const outgoing = new Map()
    for (const nodeId of fine.nodes.keys()) {
        if (!noteNodes.has(nodeId)) outgoing.set(nodeId, [])
    }
    for (const edge of fine.edges) {
        if (edge.style !== style || !outgoing.has(edge.from) || !outgoing.has(edge.to)) continue
        outgoing.get(edge.from).push(edge.to)
    }
    const queue = []
    const seen = new Set()
    for (const source of sources) {
        for (const next of outgoing.get(source) ?? []) queue.push(next)
    }
    while (queue.length > 0) {
        const current = queue.shift()
        if (seen.has(current)) continue
        seen.add(current)
        if (wanted.has(current)) return true
        for (const next of outgoing.get(current) ?? []) queue.push(next)
    }
    return false
}

// A pairing the author did not declare can only be a guess, and a guess must
// not block. Findings that depend on it are reported for review instead.
function softenUndeclared(findings, declared, coarse) {
    if (declared) return findings
    return findings.map((entry) =>
        entry.severity === "unverifiable"
            ? {
                  ...entry,
                  severity: "not-checked",
                  message: `${entry.message} (pairing with ${coarse.id ?? coarse.layer} was inferred; declare %% refines: to verify)`,
              }
            : entry,
    )
}

export function checkInterLevel(coarse, fine, context) {
    const declared = context?.declared !== false
    return softenUndeclared(checkInterLevelDeclared(coarse, fine, context), declared, coarse)
}

function checkInterLevelDeclared(coarse, fine, context) {
    const findings = []
    const coarseLayer = layerIndex(coarse.layer)
    const fineLayer = layerIndex(fine.layer)

    if (coarseLayer === null || fineLayer === null) {
        findings.push(
            finding(
                "unverifiable",
                fine,
                null,
                "layer-annotation-missing",
                `inter-level comparison needs %% layer: on both diagrams; coarse=${coarse.layer ?? "missing"} fine=${fine.layer ?? "missing"}`,
            ),
        )
        return findings
    }
    if (fineLayer <= coarseLayer) {
        findings.push(
            finding(
                "blocking",
                fine,
                null,
                "layer-order",
                `fine diagram ${fine.layer} must refine a coarser layer, but coarse is ${coarse.layer}`,
            ),
        )
        return findings
    }

    const declared = new Set(coarse.nodes.keys())
    const labelIndex = new Map()
    for (const node of coarse.nodes.values()) labelIndex.set(normalize(node.label), node.id)

    const resolved = new Map()
    for (const fineNode of fine.nodes.values()) {
        if (fine.localOnly.has(fineNode.id)) continue
        if (fine.noteNodes.has(fineNode.id)) continue
        if (context?.allowedLocalNodes?.has(fineNode.id)) continue
        const match = resolveNode(fineNode, coarse, fine)
        if (match.node) {
            resolved.set(fineNode.id, match.node.id)
            continue
        }
        const ambiguous = match.candidates?.length > 1
        findings.push({
            ...finding(
                ambiguous ? "blocking" : "unverifiable",
                fine,
                { line: fineNode.line },
                ambiguous ? "node-identity-ambiguous" : "node-unresolved",
                ambiguous
                    ? `node ${fineNode.id} resolves to multiple ${coarse.layer} candidates: ${match.candidates.map((node) => node.id).join(", ")}`
                    : `node ${fineNode.id} ("${fineNode.label ?? ""}") is neither an id, a normalized label in ${coarse.layer}, nor declared local-only`,
                undefined,
            ),
        })
    }

    for (const edge of fine.edges) {
        const from = resolved.get(edge.from)
        const to = resolved.get(edge.to)
        if (!from || !to) continue
        const coarseEdge = coarse.edges.find((candidate) => candidate.from === from && candidate.to === to)
        if (!coarseEdge) {
            // Only a solid edge can invert a dependency. A dotted edge reports a fact,
            // and facts naturally travel back toward their orchestrator.
            const reverse =
                edge.style === "solid"
                    ? coarse.edges.find(
                          (candidate) => candidate.from === to && candidate.to === from && candidate.style === "solid",
                      )
                    : null
            if (reverse) {
                findings.push(
                    finding(
                        "blocking",
                        fine,
                        edge,
                        "edge-direction-inverted",
                        `${fine.layer} edge ${edge.from} -> ${edge.to} inverts ${coarse.layer} edge ${reverse.from} -> ${reverse.to}`,
                    ),
                )
            } else if (edge.style === "solid") {
                findings.push({
                    ...finding(
                        "unverifiable",
                        fine,
                        edge,
                        "edge-undeclared-upstream",
                        `${fine.layer} command edge ${from} -> ${to} has no ${coarse.layer} counterpart; declare it in ${coarse.layer} or bind it to a spec sentence`,
                    ),
                })
            } else {
                findings.push({
                    ...finding(
                        "not-checked",
                        fine,
                        edge,
                        "extra-dotted-edge",
                        `${fine.layer} adds fact edge ${from} -.-> ${to} that ${coarse.layer} does not state; it is treated as refinement detail`,
                    ),
                })
            }
            continue
        }
        if (coarseEdge.style === "solid" && edge.style === "dotted") {
            findings.push(
                finding(
                    "blocking",
                    fine,
                    edge,
                    "edge-style-downgraded",
                    `${fine.layer} draws ${edge.from} -.-> ${edge.to} where ${coarse.layer} declares a solid command edge`,
                ),
            )
        }
        if (coarseEdge.style === "dotted" && edge.style === "solid") {
            findings.push(
                finding(
                    "blocking",
                    fine,
                    edge,
                    "dotted-upgraded-to-command",
                    `${fine.layer} draws ${edge.from} --> ${edge.to} as a command where ${coarse.layer} declares a fact edge`,
                ),
            )
        }
    }

    const fineByCoarse = new Map()
    for (const [fineId, coarseId] of resolved) {
        if (!fineByCoarse.has(coarseId)) fineByCoarse.set(coarseId, [])
        fineByCoarse.get(coarseId).push(fineId)
    }
    for (const coarseEdge of context?.coverageCheckedAtSet ? [] : coarse.edges) {
        if (coarse.noteNodes.has(coarseEdge.from) || coarse.noteNodes.has(coarseEdge.to)) continue
        const sources = fineByCoarse.get(coarseEdge.from) ?? []
        const targets = fineByCoarse.get(coarseEdge.to) ?? []
        if (sources.length === 0 || targets.length === 0) continue
        if (hasRefinementPath(fine, sources, targets, coarseEdge.style)) continue
        findings.push(
            finding(
                "warning",
                fine,
                null,
                "coarse-edge-not-refined",
                `${coarse.id ?? coarse.layer} ${coarseEdge.style} edge ${coarseEdge.from} -> ${coarseEdge.to} (${coarseEdge.label || "unlabelled"}) is not expanded by a nonzero ${fine.layer} path of the same style; detail remains for the owning Task, not verified coverage; fine source nodes=${sources.join("|")} target nodes=${targets.join("|")}`,
            ),
        )
    }

    // New lifetime scopes may not appear below L0.
    for (const subgraph of fine.subgraphs) {
        const known = coarse.subgraphs.some((candidate) => normalize(candidate.label) === normalize(subgraph.label))
        if (!known) {
            findings.push({
                ...finding(
                    "unverifiable",
                    fine,
                    { line: subgraph.line },
                    "new-lifetime-scope",
                    `subgraph "${subgraph.label}" introduces a lifetime not present in ${coarse.layer}`,
                    "bind the subgraph to a spec sentence declaring the scope",
                ),
            })
        }
    }

    for (const nodeId of context?.coverageCheckedAtSet ? [] : declared) {
        if (coarse.noteNodes.has(nodeId)) continue
        if ([...resolved.values()].includes(nodeId)) continue
        findings.push({
            ...finding(
                "warning",
                fine,
                null,
                "coarse-node-not-refined",
                `${coarse.id ?? coarse.layer} black box ${nodeId} is not expanded in ${fine.layer}; refine its internal detail in the owning Task before implementation`,
            ),
        })
    }

    return findings
}

// Missing detail is a warning, not a contradiction or proof of coverage.
// A selective view need not repeat its siblings; only explicit descendants can
// witness a node or relationship. Pair checks still reject contradictory detail.
export function checkRefinementCoverage(diagrams, pairs) {
    const findings = []
    for (const coarse of diagrams) {
        if (!pairs.some((pair) => pair.coarse === coarse)) continue
        const descendants = new Set<typeof coarse>()
        const pending = [coarse]
        for (let index = 0; index < pending.length; index++) {
            for (const pair of pairs) {
                if (!pair.declared || pair.coarse !== pending[index] || descendants.has(pair.fine)) continue
                descendants.add(pair.fine)
                pending.push(pair.fine)
            }
        }
        for (const node of coarse.nodes.values()) {
            if (coarse.noteNodes.has(node.id)) continue
            const covered = [...descendants].some((fine) =>
                [...fine.nodes.values()].some(
                    (candidate) =>
                        !fine.localOnly.has(candidate.id) &&
                        !fine.noteNodes.has(candidate.id) &&
                        resolveNode(candidate, coarse, fine).node?.id === node.id,
                ),
            )
            if (!covered)
                findings.push(
                    finding(
                        "warning",
                        coarse,
                        node,
                        "coarse-node-not-refined",
                        `${coarse.id ?? coarse.layer} black box ${node.id} ("${node.label ?? node.id}") has no node in any declared descendant refinement; internal detail remains for the owning Task`,
                    ),
                )
        }
        for (const edge of coarse.edges) {
            if (coarse.noteNodes.has(edge.from) || coarse.noteNodes.has(edge.to)) continue
            const covered = [...descendants].some((fine) => {
                const mapped = [...fine.nodes.values()]
                    .filter((node) => !fine.localOnly.has(node.id) && !fine.noteNodes.has(node.id))
                    .map((node) => ({ id: node.id, parent: resolveNode(node, coarse, fine).node?.id }))
                const sources = mapped.filter((node) => node.parent === edge.from).map((node) => node.id)
                const targets = mapped.filter((node) => node.parent === edge.to).map((node) => node.id)
                return hasRefinementPath(fine, sources, targets, edge.style)
            })
            if (!covered)
                findings.push(
                    finding(
                        "warning",
                        coarse,
                        edge,
                        "coarse-edge-not-refined",
                        `${coarse.id ?? coarse.layer} ${edge.style} edge ${edge.from} -> ${edge.to} has no nonzero same-style path in any declared descendant refinement; internal detail remains for the owning Task, not verified coverage`,
                    ),
                )
        }
    }
    return findings
}

export function checkLayerSequence(diagrams, { scope = "workstream" } = {}) {
    if (scope === "task") return []
    const findings = []
    const ordered = diagrams
        .filter((diagram) => diagram.layer)
        .slice()
        .sort((a, b) => layerIndex(a.layer) - layerIndex(b.layer))
    for (let index = 1; index < ordered.length; index += 1) {
        const previous = ordered[index - 1]
        const current = ordered[index]
        if (previous.layer === current.layer) continue
        const previousIndex = layerIndex(previous.layer)
        const currentIndex = layerIndex(current.layer)
        if (currentIndex !== previousIndex + 1) {
            findings.push({
                severity: "unverifiable",
                attribution: "diagram",
                stage: "3",
                file: current.file,
                line: current.line,
                diagram: current.answers ?? current.layer,
                rule: "layer-skipped",
                message: `layer ${previous.layer} is followed by ${current.layer}; the skipped refinement is not verified`,
            })
        }
    }
    return findings
}

export { LAYER_ORDER }

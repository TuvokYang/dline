export const stages = ["design", "refinement", "implementation", "acceptance"] as const
export type Stage = (typeof stages)[number]
export interface Options {
    workstream: string
    scope: string
    stage: Stage
    strict: boolean
    selfTest: boolean
}
export interface Location {
    file: string
    line: number
    box?: string
    task?: string
}
export type Severity = "VIOLATION" | "PENDING" | "RISK" | "UNVERIFIED" | "TOOL_ERROR" | "NOT_APPLICABLE"
export interface Finding extends Location {
    severity: Severity
    rule: string
    message: string
    related?: Location[]
}
export type Emit = (at: Location, rule: string, message: string, severity?: Severity, related?: Location[]) => void
export interface Task extends Location {
    id: string
    status: string
    acceptance: string[]
    blockers: unknown[]
    waitingFor: unknown[]
    requiredVerification: Map<string, { requiredResult: string; claim: string }>
    verification: { check: string; result: string; conclusion: string }[]
    owns: { path: string; kind: string; selector?: string }[]
    changedFiles: string[]
}
export interface Port extends Location {
    nodeId: string
    id: string
    mode: "requires" | "provides" | "out" | "in"
    type: string
    required: boolean
}
export interface Unit extends Location {
    id: string
    owner: string
    scope?: string
    responsibility?: string
    writes?: string
    role?: string
    capability?: string
    shares?: string
    resource?: string
}
export interface Binding extends Location {
    path: string
    symbol: string
}
export interface Proof extends Location {
    kind: string
    check?: string
    fault?: string
    level?: string
    contract?: string
    assembly?: string
    service?: string
    method?: string
    obligations?: string
}
export interface Link extends Location {
    from: string
    to: string
    label: string
    style: "solid" | "dotted"
    source?: string
    target?: string
    proof?: Proof
    origins?: Location[]
}
export interface View extends Location {
    units: Map<string, Unit>
    bindings: Map<string, Binding>
    delegates: Map<string, Location & { to: string }>
    ports: Map<string, Port>
    completeness: Map<string, string>
    edges: Link[]
    exceptions: (Location & { nodes: string[]; owner: string; reason: string })[]
}
export interface Contracts {
    top: View
    parts: Map<string, View>
    tasks: Map<string, Task>
    ac: string[]
    selected: Set<string>
    labels: Set<string>
}
export const portKey = (node: string, id?: string) => `${node}.${id ?? "?"}`
export const identity = (edge: Link) => JSON.stringify([edge.from, edge.source, edge.to, edge.target, edge.style, edge.label])
export const describe = (edge: Link) =>
    `${portKey(edge.from, edge.source)} ${edge.style === "solid" ? "-->" : "-.->"} ${portKey(edge.to, edge.target)} [${edge.label}]`
export const location = ({ file, line, box, task }: Location): Location => ({ file, line, box, task })
export const tally = (total: number, proven: number) => ({ total, proven, ratio: total === 0 ? null : proven / total })
export function recordMatches(task: Task, id: string): boolean {
    const last = task.verification.filter((entry) => entry.check === id).at(-1)
    const expected = task.requiredVerification.get(id)
    return Boolean(expected?.claim && last?.conclusion && last?.result === expected?.requiredResult)
}

import { readContracts } from "./contracts.js"
import { inspect } from "./facts.js"
import { compose } from "./graph.js"
import { selfTestAst } from "./lib/checks-ast.js"
import { measure } from "./metrics.js"
import { type Emit, type Finding, location, type Options } from "./model.js"
import { report } from "./report.js"

export async function analyze(options: Options, spec: string) {
    const findings: Finding[] = []
    const emit: Emit = (at, rule, message, severity = "VIOLATION", related) => {
        findings.push({ ...location(at), rule, message, severity, related: related?.map(location) })
    }
    const { scope, stage } = options
    if (!/^(all|workstream|cross-task|expanded|metrics|code-conformance|(?:task|box|refinement):[\w-]+)$/.test(scope)) {
        emit({ file: options.workstream, line: 1 }, "scope", `Unsupported scope ${scope}`, "TOOL_ERROR")
    }
    const model = readContracts(options, spec, emit)
    const graph = compose(model, emit, stage === "design" || scope === "workstream")
    const code =
        scope === "code-conformance" ||
        ((scope === "all" || scope.startsWith("task:") || scope.startsWith("box:")) &&
            ["implementation", "acceptance"].includes(stage))
    const facts = code && !findings.some((f) => f.severity === "TOOL_ERROR") ? await inspect(model, graph, emit) : undefined
    const metrics = measure(model, emit)
    const result = options.selfTest ? await selfTestAst() : null
    if (result && !result.ok) emit(model.top, "self-test", result.message, "TOOL_ERROR")
    const selfTest = { status: result ? (result.ok ? "passed" : "failed") : "skipped", message: result?.message ?? "disabled" }
    return report({ options, model, graph, facts, metrics, selfTest, findings })
}

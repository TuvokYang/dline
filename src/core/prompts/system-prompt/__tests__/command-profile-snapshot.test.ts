import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import {
    condenseToolResponse,
    deepPlanningToolResponse,
    explainChangesToolResponse,
    newRuleToolResponse,
    newTaskToolResponse,
    reportBugToolResponse,
} from "../../commands"
import { capabilityInstructions, withInstructionFeedback } from "../../instruction-xml"
import { formatResponse } from "../../responses"
import { buildTurnDiagnosis } from "../../turn-diagnosis"
import { SNAPSHOT_PROFILES, SNAPSHOT_TRANSPORTS } from "./profile-snapshot-cases"
import { checkSnapshot, checkSnapshotSet } from "./snapshot-files"

const snapshotDir = join(__dirname, "__snapshots__", "profiles", "commands")
const focusCases = [
    { name: "focus-on", enabled: true },
    { name: "focus-off", enabled: false },
]

const cases = [
    ...SNAPSHOT_PROFILES.flatMap((profile) =>
        SNAPSHOT_TRANSPORTS.flatMap((transport) =>
            focusCases.map(({ name, enabled }) => ({
                name: `deep-planning.${profile}.${transport}.${name}.command.snap`,
                generate: () =>
                    withInstructionFeedback(
                        deepPlanningToolResponse(profile, { enabled }, undefined, transport === "native"),
                        "Plan the review workflow.",
                    ),
            })),
        ),
    ),
    ...focusCases.map(({ name, enabled }) => ({
        name: `compact.${name}.command.snap`,
        generate: () => {
            const content = condenseToolResponse({ enabled })
            expect(content.startsWith('<explicit_instructions type="summarize_task">\n')).toBe(true)
            return withInstructionFeedback(content, "Keep the verification steps.")
        },
    })),
    ...(["skill", "workflow"] as const).map((kind) => ({
        name: `${kind}.injection.snap`,
        generate: () => capabilityInstructions(kind, "review", "Check the diff and report findings."),
    })),
    { name: "new-task.xml.command.snap", generate: () => withInstructionFeedback(newTaskToolResponse(), "Review the changes.") },
    {
        name: "new-task.revision.feedback.snap",
        generate: () => formatResponse.newTaskDeclinedFeedback("Keep the verification steps."),
    },
    {
        name: "explicit-refusal.feedback.snap",
        generate: () => formatResponse.toolError(formatResponse.explicitRefusal("new_task", "explicit_instruction_expired")),
    },
    ...SNAPSHOT_TRANSPORTS.map((transport) => ({
        name: `incomplete-markup.${transport}.feedback.snap`,
        generate: () => {
            const usesNativeToolCalls = transport === "native"
            const diagnosis = buildTurnDiagnosis({ kind: "tool_markup_in_text" }, { usesNativeToolCalls })
            return `${diagnosis}\n\n${formatResponse.noToolsUsed(usesNativeToolCalls)}`
        },
    })),
    {
        name: "new-rule.xml.command.snap",
        generate: () => withInstructionFeedback(newRuleToolResponse(), "Record the review & testing conventions."),
    },
    {
        name: "report-bug.xml.command.snap",
        generate: () => withInstructionFeedback(reportBugToolResponse(), "The panel is blank."),
    },
    {
        name: "explain-changes.xml.command.snap",
        generate: () => withInstructionFeedback(explainChangesToolResponse(), "HEAD~1 to HEAD"),
    },
]

describe("complete command snapshots", () => {
    afterAll(() =>
        checkSnapshotSet(
            snapshotDir,
            cases.map(({ name }) => name),
        ),
    )
    it.each(cases)("$name", ({ name, generate }) => checkSnapshot(snapshotDir, name, generate()))
})

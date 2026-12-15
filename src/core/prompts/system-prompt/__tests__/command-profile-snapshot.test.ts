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
                generate: () => deepPlanningToolResponse(profile, { enabled }, undefined, transport === "native"),
            })),
        ),
    ),
    ...focusCases.map(({ name, enabled }) => ({
        name: `compact.${name}.command.snap`,
        generate: () => {
            const content = condenseToolResponse({ enabled })
            expect(content.startsWith('<explicit_instructions type="summarize_task">\n')).toBe(true)
            return content
        },
    })),
    { name: "new-task.xml.command.snap", generate: newTaskToolResponse },
    { name: "new-rule.xml.command.snap", generate: newRuleToolResponse },
    { name: "report-bug.xml.command.snap", generate: reportBugToolResponse },
    { name: "explain-changes.xml.command.snap", generate: explainChangesToolResponse },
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

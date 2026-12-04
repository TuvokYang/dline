import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { condenseToolResponse } from "../../commands"
import { assertPromptContent } from "./snapshot-content"

const snapshotDir = join(__dirname, "__snapshots__", "profiles", "commands")
const updateSnapshots = process.env.UPDATE_NEW_PROMPT_SNAPSHOTS === "true"

const focusCases = [
    { name: "focus-on", enabled: true },
    { name: "focus-off", enabled: false },
]

describe("compact command snapshots", () => {
    it.each(focusCases)("renders the summary instruction with $name", async ({ name, enabled }) => {
        const filename = `compact.${name}.command.snap`
        const snapshot = join(snapshotDir, filename)
        const content = condenseToolResponse({ enabled })

        expect(content.startsWith('<explicit_instructions type="summarize_task">\n')).toBe(true)
        assertPromptContent(filename, content)
        if (updateSnapshots) {
            await writeFile(snapshot, content, "utf-8")
            return
        }
        expect(content).toBe(await readFile(snapshot, "utf-8"))
    })
})

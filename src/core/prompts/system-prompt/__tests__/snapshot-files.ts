import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { expect } from "vitest"
import { assertPromptContent } from "./snapshot-content"

const updateSnapshots = process.env.UPDATE_NEW_PROMPT_SNAPSHOTS === "true"

export async function checkSnapshot(directory: string, name: string, content: string): Promise<void> {
    assertPromptContent(name, content)
    const file = join(directory, name)
    if (updateSnapshots) {
        await mkdir(directory, { recursive: true })
        await writeFile(file, content, "utf-8")
        return
    }
    expect(content, name).toBe(await readFile(file, "utf-8"))
}

export async function checkSnapshotSet(directory: string, expected: readonly string[]): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true })
    const names = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".snap")).map((entry) => entry.name)
    // Report unexpected baselines instead of deleting them in update mode.
    expect(names.sort(), directory).toEqual([...expected].sort())
}

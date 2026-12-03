import * as path from "node:path"
import { TaskFileTracker } from "@integrations/checkpoints/TaskFileTracker"
import { describe, expect, it } from "vitest"
import { ActiveTaskContext } from "../ActiveTaskContextProvider"

const cwd = path.resolve("workspace")

function setup() {
    const tracker = new TaskFileTracker("peer")
    const edit = (file: string) => tracker.trackModification(path.join(cwd, file))
    const options = {
        controllers: [{ describeActiveTask: () => ({ taskId: "peer", summary: "Peer task", phase: "running", files: tracker }) }],
        currentCwd: cwd,
        excludeTaskId: "receiver",
    }
    const receiver = new ActiveTaskContext()
    return { tracker, edit, capture: (context = receiver) => context.capture(options)! }
}

function listedFiles(text: string): string[] {
    return text.split("\n").flatMap((line) => (line.startsWith("    - ") ? [line.slice(6)] : []))
}

describe("active task file changes", () => {
    it("delivers each edit independently to each receiving task, even after checkpoint settlement", () => {
        const { tracker, edit, capture } = setup()
        const otherReceiver = new ActiveTaskContext()
        edit("first.ts")
        tracker.clearModifiedFiles()

        const first = capture()
        expect(listedFiles(first.text)).toEqual(["first.ts"])
        first.acknowledge()
        expect(listedFiles(capture().text)).toEqual([])
        expect(listedFiles(capture(otherReceiver).text)).toEqual(["first.ts"])

        edit("second.ts")
        edit("first.ts")
        expect(listedFiles(capture().text)).toEqual(["second.ts", "first.ts"])
    })

    it("keeps previews and edits made while a round is being prepared available", () => {
        const { edit, capture } = setup()
        edit("changed.ts")
        const preview = capture()
        const prepared = capture()
        expect(listedFiles(prepared.text)).toEqual(listedFiles(preview.text))

        edit("changed.ts")
        edit("later.ts")
        prepared.acknowledge()
        expect(listedFiles(capture().text)).toEqual(["changed.ts", "later.ts"])
    })

    it("delivers paths that did not fit in one round on the next round", () => {
        const { edit, capture } = setup()
        const files = Array.from({ length: 51 }, (_, index) => `file-${index}.ts`)
        files.forEach(edit)

        const first = capture()
        expect(listedFiles(first.text)).toEqual([...files.slice(0, 50), "... 1 more"])
        first.acknowledge()
        const second = capture()
        expect(listedFiles(second.text)).toEqual([files[50]])
        second.acknowledge()
        expect(listedFiles(capture().text)).toEqual([])
    })
})

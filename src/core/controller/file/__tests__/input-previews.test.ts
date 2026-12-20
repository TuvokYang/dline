import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { InputResourceStore, referenceOf } from "@core/input-semantics/InputResourceStore"
import { openTaskInputResources } from "@core/input-semantics/TaskInputResourceStore"
import { InputResourceRequest } from "@shared/proto/dline/file"
import { toProtoSemanticResourceRef } from "@shared/proto-conversions/input-semantics/document"
import { expect, it, vi } from "vitest"
import type { Controller } from "../.."
import { readInputResourceImage } from "../readInputResourceImage"
import { removeInputResource } from "../removeInputResource"

vi.mock("@core/input-semantics/TaskInputResourceStore", () => ({ openTaskInputResources: vi.fn() }))

it("previews verified image bytes for the displayed queue without granting access to another task or deletion", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "input-preview-"))
    const store = new InputResourceStore({
        owner: { kind: "task", taskId: "shown" },
        resourceDirectory: (id) => path.join(directory, id),
    })
    vi.mocked(openTaskInputResources).mockReturnValue(store)
    const bytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
    )
    try {
        const staged = await store.stagePastedImage("shot.png", bytes)
        if (!staged.ok) throw new Error(staged.failure.message)
        const ref = referenceOf(staged.value)
        const request = InputResourceRequest.create({ ref: toProtoSemanticResourceRef(ref) })
        let shown = "other"
        const controller = { getCurrentTaskId: () => shown } as Controller
        expect((await readInputResourceImage(controller, request)).error).toBeDefined()
        expect(openTaskInputResources).not.toHaveBeenCalled()
        shown = "shown"
        expect((await removeInputResource(controller, request)).error).toBeDefined()
        const preview = await readInputResourceImage(controller, request)
        expect(preview.data).toEqual(Uint8Array.from(bytes))
        expect(preview.mimeType).toBe("image/png")
        const stale = toProtoSemanticResourceRef({ ...ref, generation: ref.generation + 1 })
        expect((await readInputResourceImage(controller, InputResourceRequest.create({ ref: stale }))).error).toBeDefined()
    } finally {
        vi.mocked(openTaskInputResources).mockReset()
        await rm(directory, { recursive: true, force: true })
    }
})

import { get } from "node:http"
import { serveVideo } from "@hosts/vscode/ui-preview/VideoServer"
import { describe, expect, it, vi } from "vitest"
import { withPreviewFile } from "../WorkspacePreview"

// Model file sizes at both sides of open without creating large files or accessing a real workspace file.
const source = vi.hoisted(() => ({ size: 0, openedSize: 0, close: vi.fn(), read: vi.fn() }))
vi.mock("node:fs/promises", () => {
    const entry = (size: number) => ({ isFile: () => true, size, dev: 2, ino: 9 })
    return {
        default: { realpath: async (file: string) => file },
        stat: async () => entry(source.size),
        open: async () => ({ stat: async () => entry(source.openedSize), close: source.close, read: source.read }),
    }
})

describe("approved workspace preview reads", () => {
    const workspace = { cwd: process.cwd(), canRead: () => true }
    it.each([
        ["a.webm", 1_000_000_000, 1_000_000_000, true],
        ["b.mp4", 1_000_000_001, 1_000_000_001, false],
        ["c.mp4", 1024, 1_000_000_001, false],
        ["d.png", 262_145, 262_145, false],
        ["e.svg", 262_144, 262_144, true],
    ] as const)("checks %s before passing an open handle to the consumer", async (file, size, openedSize, allowed) => {
        Object.assign(source, { size, openedSize })
        source.close.mockClear()
        const consume = vi.fn(async (file: { size: number }) => file.size)
        const result = withPreviewFile(workspace, file, new AbortController().signal, consume)
        if (allowed) await expect(result).resolves.toBe(openedSize)
        else {
            await expect(result).rejects.toMatchObject({ code: "file_too_large" })
            expect(consume).not.toHaveBeenCalled()
        }
        if (allowed || size !== openedSize) expect(source.close).toHaveBeenCalledOnce()
    })

    it("seeks to the last bytes of a decimal GB without reading or allocating the intervening data", async () => {
        const lease = new AbortController()
        source.size = source.openedSize = 1_000_000_000
        source.read.mockImplementation((buffer: Buffer, offset: number, length: number, position: number) => {
            if (length > 8 || (position !== 0 && position !== 999_999_996)) throw new Error("Unexpected video read")
            const bytesRead = buffer.write(position === 0 ? "0000ftyp" : "tail", offset, length)
            return { bytesRead }
        })
        try {
            const url = await serveVideo(
                {
                    format: "mp4",
                    signal: lease.signal,
                    read: (signal, consume) => withPreviewFile(workspace, "movie.mp4", signal, consume),
                },
                () => lease.abort(),
            )
            const response = await new Promise<{ range?: string; content: string; type?: string }>((resolve, reject) => {
                const options = { headers: { Range: "bytes=999999996-" }, signal: AbortSignal.timeout(3000), agent: false }
                get(url, options, (res) => {
                    let content = ""
                    res.on("data", (data) => {
                        content += data
                    })
                    res.on("end", () =>
                        resolve({ range: res.headers["content-range"], type: res.headers["content-type"], content }),
                    )
                    res.on("error", reject)
                }).on("error", reject)
            })
            expect(response).toEqual({ range: "bytes 999999996-999999999/1000000000", type: "video/mp4", content: "tail" })
        } finally {
            lease.abort()
        }
    })

    it("does not open after cancellation and releases the handle on interrupted consumption", async () => {
        source.close.mockClear()
        source.size = source.openedSize = 4096
        const controller = new AbortController()
        const read = () =>
            withPreviewFile(workspace, "clip.mp4", controller.signal, async () => {
                controller.abort()
                controller.signal.throwIfAborted()
            })
        await expect(read()).rejects.toMatchObject({ name: "AbortError" })
        await expect(read()).rejects.toMatchObject({ name: "AbortError" })
        expect(source.close).toHaveBeenCalledOnce()
    })
})

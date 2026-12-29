import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { type IncomingHttpHeaders, request, Server } from "node:http"
import os from "node:os"
import path from "node:path"
import type { Controller } from "@core/controller"
import { PreviewService } from "@core/preview/PreviewService"
import { withPreviewFile } from "@core/preview/WorkspacePreview"
import { InstanceLayout } from "@core/storage/instance"
import type { VideoReply, VideoRequest } from "@shared/preview"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { VideoChannel } from "../VideoChannel"

function probe(url: string, headers: Record<string, string> = {}, method = "GET") {
    const address = new URL(url)
    if (address.hostname !== "127.0.0.1" || address.protocol !== "http:") throw new Error("Expected local fixture")
    return new Promise<{ status?: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        const client = request(address, { method, headers, agent: false, signal: AbortSignal.timeout(3000) }, (response) => {
            const chunks: Buffer[] = []
            response.on("data", (chunk) => chunks.push(chunk))
            response.on("error", reject)
            response.on("end", () =>
                resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }),
            )
        })
        client.on("error", reject)
        client.end()
    })
}

// A released ephemeral port can be recycled by another concurrent test server before this
// probe runs, so the connection may be refused or reset. Both prove the closed listener
// served no HTTP response; a listener that stayed open would answer the request.
async function expectClosed(url: string) {
    const outcome = await probe(url).catch((error: NodeJS.ErrnoException) => error)
    expect(outcome).toMatchObject({ code: expect.stringMatching(/^ECONN(?:REFUSED|RESET)$/) })
}

describe("desktop playback of approved workspace videos", () => {
    const bytes = Buffer.concat([Buffer.from("1a45dfa3", "hex"), Buffer.from("sample video range")])
    const file = "clip.webm"
    let root: string
    let channel: VideoChannel
    let previews: PreviewService
    let open: VideoRequest
    let replies: VideoReply[]
    let allowed: boolean

    beforeEach(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), "preview-playback-"))
        const taskId = "test-task"
        const taskInstanceId = randomUUID()
        const layout = new InstanceLayout(path.join(root, taskId))
        const writer = new PreviewService(layout, taskId, { canWrite: () => true })
        await writeFile(path.join(root, file), bytes)
        const { revision } = await withPreviewFile(
            { cwd: root, canRead: () => true },
            file,
            writer.openingSignal,
            ({ targetHash }) => writer.linkVideo({ path: file, targetHash }, "test-link"),
        )
        writer.stopWriting()
        previews = new PreviewService(layout, taskId)
        const task = { taskId, taskInstanceId, owners: { previews } }
        const manager = { getPrimaryRoot: () => ({ path: root }) }
        allowed = true
        const ignore = { validateAccess: () => allowed }
        const controller = {
            task,
            currentOpening: () => task,
            previewSignal: () => previews.openingSignal,
            stateManager: { getGlobalStateKey: () => false },
            ensureWorkspaceManager: async () => manager,
            getWorkspaceManager: () => manager,
            ensureIgnoreController: async () => ignore,
            getIgnoreController: () => ignore,
        } as unknown as Controller
        replies = []
        channel = new VideoChannel(Promise.resolve(controller), async (message) => {
            replies.push(message)
            return true
        })
        open = {
            type: "dlineOpenVideo",
            requestId: randomUUID(),
            taskId,
            taskInstanceId,
            previewId: revision.previewId,
            versionId: revision.versionId,
        }
    })

    afterEach(async () => {
        channel?.dispose()
        previews?.stopWriting()
        if (root) await rm(root, { recursive: true, force: true })
    })

    async function result(index: number) {
        await vi.waitFor(() => expect(replies.length).toBeGreaterThan(index))
        return replies[index].result
    }

    async function play() {
        channel.handle(open)
        const reply = await result(0)
        if (!("url" in reply)) throw new Error(`Unexpected playback error: ${reply.error}`)
        expect(reply.format).toBe("webm")
        return reply.url
    }

    it("serves exact byte slices, HEAD and suffixes and refuses invalid ranges or a different resource", async () => {
        const url = await play()
        const head = await probe(url, {}, "HEAD")
        expect(head.status).toBe(200)
        expect(head.headers).toMatchObject({
            "content-length": String(bytes.length),
            "accept-ranges": "bytes",
            "content-type": "video/webm",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
        })
        expect(head.headers["access-control-allow-origin"]).toBeUndefined()
        expect(head.body.length).toBe(0)
        expect((await probe(url, {}, "POST")).status).toBe(405)
        expect((await probe(url, { host: "wrong.invalid" })).status).toBe(404)
        expect((await probe(`${url}0`)).status).toBe(404)
        expect((await probe(`${url}?file=another.mp4`)).status).toBe(404)
        const slice = await probe(url, { range: "bytes=4-9" })
        expect(slice.status).toBe(206)
        expect(slice.headers["content-range"]).toBe(`bytes 4-9/${bytes.length}`)
        expect(slice.body.toString()).toBe("sample")
        expect((await probe(url, { range: "bytes=-5" })).body.toString()).toBe("range")
        expect((await probe(url, { range: "bytes=11-" })).body.toString()).toBe("video range")
        for (const range of ["bytes=9-0", "bytes=1-2,4-5", "bytes=-0", `bytes=${bytes.length}-`]) {
            const rejected = await probe(url, { range })
            expect(rejected.status).toBe(416)
            expect(rejected.headers["content-range"]).toBe(`bytes */${bytes.length}`)
            expect(rejected.body.length).toBe(0)
        }
        expect((await probe(url)).body).toEqual(bytes)
    })

    it("reopens the same location on seek and revokes the lease when permission changes", async () => {
        const url = await play()
        await writeFile(path.join(root, file), Buffer.concat([bytes, Buffer.from("new")]))
        expect((await probe(url, { range: "bytes=-3" })).body.toString()).toBe("new")
        allowed = false
        const denied = await probe(url).catch((error: NodeJS.ErrnoException) => error.code)
        if (typeof denied === "object") expect(denied.body.length).toBe(0)
        else expect(denied).toBe("ECONNRESET")
        expect(await result(1)).toEqual({ error: "path_denied" })
        allowed = true
        await expectClosed(url)
    })

    async function watchPlayback() {
        const listen = vi.spyOn(Server.prototype, "listen")
        try {
            const url = await play()
            const [server] = listen.mock.contexts
            if (!(server instanceof Server)) throw new Error("Expected a playback server")
            expect(server.address()).toMatchObject({ port: Number(new URL(url).port) })
            return { url, server, closed: once(server, "close") }
        } finally {
            listen.mockRestore()
        }
    }

    it.each(["release", "reload", "dispose", "closing"])("stops accepting connections on %s", async (action) => {
        const { url, server, closed } = await watchPlayback()
        if (action === "release") channel.handle({ type: "dlineReleaseVideo", requestId: open.requestId })
        if (action === "reload") channel.handle({ type: "webviewReady" })
        if (action === "dispose") channel.dispose()
        if (action === "closing") previews.stopWriting()
        // Revocation is synchronous; probe the port only after the listener has finished closing.
        expect(server.listening).toBe(false)
        await closed
        await expectClosed(url)
    })

    it("never grants access to a path override, stale opening, wrong version or cancelled request", async () => {
        channel.handle({ ...open, path: "another.mp4" } as VideoRequest)
        channel.handle({ ...open, requestId: randomUUID(), taskInstanceId: randomUUID() })
        expect(await result(0)).toEqual({ error: "path_denied" })
        channel.handle({ ...open, requestId: randomUUID(), versionId: randomUUID() })
        expect(await result(1)).toEqual({ error: "failed" })
        channel.handle(open)
        channel.handle({ type: "dlineReleaseVideo", requestId: open.requestId })
        await rm(path.join(root, file))
        channel.handle({ ...open, requestId: randomUUID() })
        expect(await result(2)).toEqual({ error: "path_missing" })
        expect(replies.some((reply) => reply.requestId === open.requestId)).toBe(false)
    })

    it("distinguishes a changed container from a missing video", async () => {
        await writeFile(path.join(root, file), "not a video")
        channel.handle(open)
        expect(await result(0)).toEqual({ error: "unsupported" })
    })
})

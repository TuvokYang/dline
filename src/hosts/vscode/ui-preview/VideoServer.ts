import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { pipeline } from "node:stream/promises"
import type { PlaybackSource } from "@core/controller/task/openVideo"
import { PreviewError } from "@core/ui-preview/PreviewData"
import type { PreviewSource } from "@core/ui-preview/WorkspacePreview"
import { VIDEO_ROUTE } from "@shared/ui-preview"

const LOOPBACK = "127.0.0.1"
const BUFFER_SIZE = 64 * 1024
const IDLE_MS = 30_000

/** Only a single byte range is needed for browser media buffering and seeking. */
function byteRange(header: string | undefined, size: number) {
    if (header === undefined) return { start: 0, end: size - 1 }
    const match = /^bytes=(\d*)-(\d*)$/i.exec(header)
    if (!match || (!match[1] && !match[2])) return undefined
    const from = Number(match[1])
    const to = Number(match[2])
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return undefined
    if (!match[1]) return to ? { start: Math.max(0, size - to), end: size - 1 } : undefined
    const end = match[2] ? Math.min(size - 1, to) : size - 1
    return from <= end ? { start: from, end } : undefined
}

/** Reject unrelated files with video extensions. The media decoder still owns codec validation. */
async function checkContainer({ handle }: PreviewSource, format: PlaybackSource["format"]) {
    const header = Buffer.alloc(8)
    const { bytesRead } = await handle.read(header, 0, header.length, 0)
    const matches = format === "webm" ? header.readUInt32BE() === 0x1a45dfa3 : header.toString("latin1", 4) === "ftyp"
    if (bytesRead < header.length || !matches) throw new PreviewError("invalid_input", "Unsupported video container.")
}

async function* videoBytes(file: PreviewSource, start: number, end: number, signal: AbortSignal) {
    let offset = start
    while (offset <= end) {
        signal.throwIfAborted()
        file.checkAccess()
        const chunk = Buffer.allocUnsafe(Math.min(BUFFER_SIZE, end - offset + 1))
        const { bytesRead } = await file.handle.read(chunk, 0, chunk.length, offset)
        if (!bytesRead) throw new Error("Video ended before the requested range.")
        signal.throwIfAborted()
        yield chunk.subarray(0, bytesRead)
        offset += bytesRead
    }
}

async function sendVideo(source: PlaybackSource, request: IncomingMessage, response: ServerResponse, signal: AbortSignal) {
    await source.read(signal, async (file) => {
        await checkContainer(file, source.format)
        signal.throwIfAborted()
        const range = byteRange(request.headers.range, file.size)
        response.setHeader("Accept-Ranges", "bytes")
        if (!range) {
            response.writeHead(416, { "Content-Range": `bytes */${file.size}` }).end()
            return
        }
        const { start, end } = range
        response.setHeader("Content-Type", `video/${source.format}`)
        response.setHeader("Content-Length", end - start + 1)
        if (request.headers.range !== undefined) {
            response.statusCode = 206
            response.setHeader("Content-Range", `bytes ${start}-${end}/${file.size}`)
        }
        if (request.method === "HEAD") {
            response.end()
            return
        }
        await pipeline(videoBytes(file, start, end, signal), response, { signal })
    })
}

/** One ephemeral capability per mounted card. No path, directory or proxy parameters. */
export async function serveVideo(source: PlaybackSource, failed: (error: unknown) => void) {
    const { signal } = source
    await source.read(signal, (file) => checkContainer(file, source.format))
    signal.throwIfAborted()
    const route = VIDEO_ROUTE + randomBytes(32).toString("hex")
    const server = createServer({ headersTimeout: 10_000, requestTimeout: IDLE_MS }, (request, response) => {
        response.setHeader("Cache-Control", "no-store")
        response.setHeader("X-Content-Type-Options", "nosniff")
        const destination = request.headers["sec-fetch-dest"]
        if (
            signal.aborted ||
            request.socket.remoteAddress !== LOOPBACK ||
            request.headers.host !== `${LOOPBACK}:${request.socket.localPort}` ||
            request.url !== route ||
            (destination && destination !== "video")
        ) {
            response.writeHead(404).end()
            return
        }
        if (request.method !== "GET" && request.method !== "HEAD") {
            response.writeHead(405, { Allow: "GET, HEAD" }).end()
            return
        }
        const client = new AbortController()
        response.once("close", () => client.abort())
        const attempt = AbortSignal.any([client.signal, signal])
        void sendVideo(source, request, response, attempt).catch((error) => {
            if (!signal.aborted && (!client.signal.aborted || error instanceof PreviewError)) failed(error)
            if (!response.headersSent && !response.destroyed) response.writeHead(404).end()
            else response.destroy()
        })
    })
    server.maxConnections = 8
    server.setTimeout(IDLE_MS)
    server.listen({ host: LOOPBACK, port: 0, signal })
    await once(server, "listening", { signal })
    signal.throwIfAborted()
    signal.addEventListener("abort", () => server.closeAllConnections(), { once: true })
    server.on("error", failed)
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("No local video address.")
    return `http://${LOOPBACK}:${address.port}${route}`
}

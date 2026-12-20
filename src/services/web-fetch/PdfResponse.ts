import { MAX_ATTACHED_PDF_BYTES } from "@shared/attachments"
import { PDF_MEDIA_TYPE } from "@shared/input-semantics/media-types"
import type { DocumentInputLimits } from "@shared/messages/attached-documents"
import { fetch } from "@shared/net"

export interface FetchedPdf {
    readonly bytes: Buffer
    readonly pageCount: number
}

export class PdfFetchError extends Error {
    constructor(
        readonly reason: "pdfUnsupported" | "pdfTooLarge" | "pdfInvalid" | "pdfUnavailable" | "downloadBlocked" | "pdfStorage",
    ) {
        super(reason)
    }
}

export function isPdfUrl(url: string): boolean {
    return /\.pdf$/i.test(new URL(url).pathname)
}

export function mediaType(value: string | null): string {
    return value?.split(";", 1)[0].trim().toLowerCase() ?? ""
}

/** Check the decoded stream too: a compressed or chunked response can exceed its advertised size. */
export async function readPdf(
    status: number,
    headers: Headers,
    chunks: AsyncIterable<Uint8Array>,
    limits: DocumentInputLimits | undefined,
    signal: AbortSignal,
): Promise<FetchedPdf> {
    if (!limits) throw new PdfFetchError("pdfUnsupported")
    if (status !== 200) throw new PdfFetchError("pdfUnavailable")
    const type = mediaType(headers.get("content-type"))
    if (type && type !== PDF_MEDIA_TYPE && type !== "application/octet-stream") throw new PdfFetchError("pdfInvalid")
    const cap = Math.min(MAX_ATTACHED_PDF_BYTES, limits.maxTotalBytes)
    if (Number(headers.get("content-length")) > cap) throw new PdfFetchError("pdfTooLarge")
    const parts: Uint8Array[] = []
    let size = 0
    for await (const chunk of chunks) {
        signal.throwIfAborted()
        size += chunk.byteLength
        if (size > cap) throw new PdfFetchError("pdfTooLarge")
        parts.push(chunk)
    }
    signal.throwIfAborted()
    const bytes = Buffer.concat(parts, size)
    if (!/^%PDF-\d\.\d/.test(bytes.toString("latin1", 0, 8)) || !/%%EOF\s*$/.test(bytes.subarray(-1024).toString("latin1"))) {
        throw new PdfFetchError("pdfInvalid")
    }
    // Validate the page tree from memory without rendering, extracting text or
    // opening the retained file. Only the original response goes to the model.
    const pageCount = await countPages(bytes)
    signal.throwIfAborted()
    if (limits.maxTotalPages !== undefined && pageCount > limits.maxTotalPages) throw new PdfFetchError("pdfTooLarge")
    return { bytes, pageCount }
}

async function countPages(bytes: Buffer): Promise<number> {
    // @ts-expect-error Only the package's top-level entry point has declarations.
    const { default: pdf } = await import("pdf-parse/lib/pdf-parse")
    try {
        // PDF.js addresses substreams from byte zero of the backing store. Never give it
        // a pooled Buffer or allow cloning through Buffer's pool-backed constructor.
        const input = bytes.byteLength === bytes.buffer.byteLength ? new Uint8Array(bytes.buffer) : new Uint8Array(bytes)
        const { numpages } = await pdf(input, { max: 1, pagerender: async () => "" })
        if (Number.isSafeInteger(numpages) && numpages > 0) return numpages
    } catch {
        // A parser exception can contain untrusted document data.
        throw new PdfFetchError("pdfInvalid")
    }
    throw new PdfFetchError("pdfInvalid")
}

/** Direct PDF links never need a browser, a file name from the server or a disk cache. */
export async function fetchPdf(url: string, limits: DocumentInputLimits | undefined, signal: AbortSignal): Promise<FetchedPdf> {
    if (!limits) throw new PdfFetchError("pdfUnsupported")
    try {
        const response = await fetch(url, {
            signal,
            credentials: "omit",
            cache: "no-store",
            headers: { Accept: PDF_MEDIA_TYPE },
        })
        const body = response.body
        if (!body) throw new PdfFetchError("pdfUnavailable")
        try {
            return await readPdf(response.status, response.headers, body, limits, signal)
        } finally {
            await body.cancel().catch(() => undefined)
        }
    } catch (error) {
        signal.throwIfAborted()
        if (error instanceof PdfFetchError) throw error
        throw new PdfFetchError("pdfUnavailable")
    }
}

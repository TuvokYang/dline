import { PDF_MEDIA_TYPE } from "@shared/input-semantics/media-types"
import type { DocumentInputLimits } from "@shared/messages/attached-documents"
import type { CDPSession, Page, Protocol } from "puppeteer-core"
import type { PageMarkdown } from "../browser/UrlContentFetcher"
import { type FetchedPdf, isPdfUrl, mediaType, PdfFetchError, readPdf } from "./PdfResponse"

export type WebDocument = PageMarkdown | { pdf: FetchedPdf; statusCode: number }

async function* responseBytes(session: CDPSession, requestId: string, signal: AbortSignal) {
    const { stream } = await session.send("Fetch.takeResponseBodyAsStream", { requestId })
    try {
        for (;;) {
            signal.throwIfAborted()
            const chunk = await session.send("IO.read", { handle: stream, size: 64 * 1024 })
            if (chunk.data) yield Buffer.from(chunk.data, chunk.base64Encoded ? "base64" : "utf8")
            if (chunk.eof) return
        }
    } finally {
        await session.send("IO.close", { handle: stream }).catch(() => undefined)
    }
}

/**
 * One isolated browser per fetch. Intercept the main response before Chromium can
 * turn it into a viewer page or an attachment. The provider closes the browser on
 * either outcome, including a navigation still paused while returning a PDF.
 */
export async function readBrowserDocument(
    page: Page,
    navigate: () => Promise<PageMarkdown>,
    limits: DocumentInputLimits | undefined,
    signal: AbortSignal,
): Promise<WebDocument> {
    const session = await page.createCDPSession()
    const browser = await page.browser().target().createCDPSession()
    await browser.send("Browser.setDownloadBehavior", { behavior: "deny" })
    await page.setCacheEnabled(false)
    const { frameTree } = await session.send("Page.getFrameTree")
    const inspect = async (event: Protocol.Fetch.RequestPausedEvent): Promise<WebDocument | undefined> => {
        const { requestId, responseStatusCode: status, responseHeaders, frameId } = event
        if (frameId === frameTree.frame.id && status && (status < 300 || status >= 400)) {
            const headers = new Headers()
            for (const { name, value } of responseHeaders ?? []) headers.append(name, value)
            const type = mediaType(headers.get("content-type"))
            const disposition = headers.get("content-disposition") ?? ""
            if (type === PDF_MEDIA_TYPE || isPdfUrl(event.request.url) || /filename\*?=.*\.pdf\b/i.test(disposition)) {
                const pdf = await readPdf(status, headers, responseBytes(session, requestId, signal), limits, signal)
                return { pdf, statusCode: status }
            }
            if (/^attachment\b/i.test(disposition) || type === "application/octet-stream") {
                throw new PdfFetchError("downloadBlocked")
            }
        }
        await session.send("Fetch.continueRequest", { requestId })
        return undefined
    }
    await session.send("Fetch.enable", { patterns: [{ resourceType: "Document", requestStage: "Response" }] })
    const intercepted = new Promise<WebDocument>((resolve, reject) => {
        session.on("Fetch.requestPaused", (event) => {
            void inspect(event).then(
                (document) => {
                    if (document) resolve(document)
                },
                (error) => reject(error instanceof PdfFetchError ? error : new PdfFetchError("pdfUnavailable")),
            )
        })
    })
    signal.throwIfAborted()
    return Promise.race([intercepted, navigate()])
}

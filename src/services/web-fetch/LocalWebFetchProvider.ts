import type { DocumentInputLimits } from "@shared/messages/attached-documents"
import type { Page } from "puppeteer-core"
import { type PageMarkdown, UrlContentFetcher } from "@/services/browser/UrlContentFetcher"
import { readBrowserDocument, type WebDocument } from "./BrowserDocument"
import { browserFetchDescriptor } from "./browser-fetch-descriptor"
import { fetchPdf, isPdfUrl, PdfFetchError } from "./PdfResponse"

export interface UrlContentFetcherPort {
    launchBrowser(signal?: AbortSignal): Promise<Page>
    urlToMarkdown(url: string, signal?: AbortSignal): Promise<PageMarkdown>
    closeBrowser(): Promise<void>
}

export interface LocalWebFetchRequest {
    readonly url: string
    readonly prompt?: string
    readonly signal?: AbortSignal
    readonly timeoutMs?: number
    readonly pdfLimits?: DocumentInputLimits
}

export type LocalWebFetchResponse = WebDocument & {
    readonly url: string
    readonly source: typeof browserFetchDescriptor.source
}

export interface LocalWebFetchProvider {
    readonly supportsPrompt: boolean
    fetch(request: LocalWebFetchRequest): Promise<LocalWebFetchResponse>
}

const DEFAULT_WEB_FETCH_TIMEOUT_MS = 30_000

interface FetchCancellationScope {
    readonly signal: AbortSignal
    dispose(): void
}

function abortError(signal: AbortSignal): Error {
    return signal.reason instanceof Error ? signal.reason : new Error("Web fetch operation was cancelled")
}

function waitForAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(abortError(signal))
        // The operation can abort synchronously during startup. Still observe its settlement.
        if (signal.aborted) onAbort()
        else signal.addEventListener("abort", onAbort, { once: true })
        promise.then(
            (value) => {
                signal.removeEventListener("abort", onAbort)
                resolve(value)
            },
            (error: unknown) => {
                signal.removeEventListener("abort", onAbort)
                reject(error)
            },
        )
    })
}

function createCancellationScope(externalSignal: AbortSignal | undefined, timeoutMs: number): FetchCancellationScope {
    const controller = new AbortController()
    const forwardExternalAbort = () => controller.abort(externalSignal?.reason ?? new Error("Web fetch operation was cancelled"))
    if (externalSignal?.aborted) {
        forwardExternalAbort()
    } else {
        externalSignal?.addEventListener("abort", forwardExternalAbort, { once: true })
    }
    const timeout = setTimeout(() => {
        controller.abort(new Error(`Web fetch timed out after ${Math.ceil(timeoutMs / 1_000)} seconds`))
    }, timeoutMs)
    return {
        signal: controller.signal,
        dispose: () => {
            clearTimeout(timeout)
            externalSignal?.removeEventListener("abort", forwardExternalAbort)
        },
    }
}

/** Fetch and clean one webpage with an isolated browser lifecycle. */
export class BrowserWebFetchProvider implements LocalWebFetchProvider {
    readonly supportsPrompt = browserFetchDescriptor.supportsPrompt

    constructor(private readonly createFetcher: () => UrlContentFetcherPort = () => new UrlContentFetcher()) {}

    async fetch(request: LocalWebFetchRequest): Promise<LocalWebFetchResponse> {
        const url = new URL(request.url)
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
            throw new PdfFetchError("downloadBlocked")
        }
        const timeoutMs = request.timeoutMs ?? DEFAULT_WEB_FETCH_TIMEOUT_MS
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            throw new Error("Web fetch timeout must be a positive finite number")
        }
        const cancellation = createCancellationScope(request.signal, timeoutMs)
        const source = { ...browserFetchDescriptor.source }
        if (isPdfUrl(request.url)) {
            try {
                cancellation.signal.throwIfAborted()
                const pdf = await waitForAbort(fetchPdf(request.url, request.pdfLimits, cancellation.signal), cancellation.signal)
                return { pdf, statusCode: 200, url: request.url, source }
            } finally {
                cancellation.dispose()
            }
        }
        const fetcher = this.createFetcher()
        let response: LocalWebFetchResponse | undefined
        let operationFailed = false
        let operationError: unknown
        try {
            response = await waitForAbort(
                (async () => {
                    const page = await fetcher.launchBrowser(cancellation.signal)
                    const document = await readBrowserDocument(
                        page,
                        () => fetcher.urlToMarkdown(request.url, cancellation.signal),
                        request.pdfLimits,
                        cancellation.signal,
                    )
                    return { ...document, url: request.url, source }
                })(),
                cancellation.signal,
            )
        } catch (error) {
            operationFailed = true
            operationError = error
        }

        const closePromise = fetcher.closeBrowser()
        let closeFailed = false
        let closeError: unknown
        try {
            await waitForAbort(closePromise, cancellation.signal)
        } catch (error) {
            closeFailed = true
            closeError = error
        } finally {
            cancellation.dispose()
        }

        if (operationFailed) throw operationError
        if (closeFailed) throw closeError
        if (!response) throw new Error("Web fetch completed without a response")
        return response
    }
}

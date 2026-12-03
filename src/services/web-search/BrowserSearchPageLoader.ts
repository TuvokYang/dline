import type { Browser } from "puppeteer-core"
import { StateManager } from "@/core/storage/StateManager"
import { ensureChromiumExists } from "@/services/browser/utils"

/**
 * One fetched search page.
 *
 * `status` is the HTTP status of the navigation, or 0 when the navigation
 * produced no HTTP response. Providers need it because a search engine can
 * answer a refused client with a non-error status and a challenge document:
 * without the status a challenge page is indistinguishable from a page that
 * genuinely matched nothing.
 */
export interface BrowserSearchPage {
    readonly html: string
    readonly status: number
}

export interface BrowserSearchPageLoader {
    load(url: string): Promise<BrowserSearchPage>
}

/** The desktop identity the search engines see instead of the automation default. */
const SEARCH_USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"

/**
 * Load one search page in an isolated browser lifecycle.
 *
 * Search engines refuse a client they can recognise as automation: DuckDuckGo answers its HTML
 * endpoint with an HTTP 202 anomaly page instead of results. Puppeteer marks every page it
 * drives (`--enable-automation` plus `navigator.webdriver`), so the launch drops that marker and
 * the page keeps the ordinary visitor shape. This is what makes the engine answer at all; it is
 * not a way to bypass a challenge that was legitimately issued.
 */
export class PuppeteerBrowserSearchPageLoader implements BrowserSearchPageLoader {
    async load(url: string): Promise<BrowserSearchPage> {
        let browser: Browser | undefined
        try {
            const stats = await ensureChromiumExists()
            const browserSettings = StateManager.get().getGlobalSettingsKey("browserSettings")
            const customArgs = browserSettings.customArgs?.trim().split(/\s+/).filter(Boolean) ?? []
            browser = await stats.puppeteer.launch({
                args: [`--user-agent=${SEARCH_USER_AGENT}`, "--disable-blink-features=AutomationControlled", ...customArgs],
                // Keep the automation banner out of the session so the page is not marked.
                ignoreDefaultArgs: ["--enable-automation"],
                executablePath: stats.executablePath,
            })
            const page = await browser.newPage()
            await page.setUserAgent(SEARCH_USER_AGENT)
            await page.setExtraHTTPHeaders({ "Accept-Language": "en-US,en;q=0.9" })
            await page.evaluateOnNewDocument(() => {
                // A real visitor's window does not expose the automation flag.
                Object.defineProperty(navigator, "webdriver", { get: () => undefined })
            })
            const response = await page.goto(url, { timeout: 15_000, waitUntil: ["domcontentloaded", "networkidle2"] })
            return { html: await page.content(), status: response?.status() ?? 0 }
        } finally {
            await browser?.close()
        }
    }
}

import { BrowserHtmlSearchProvider } from "./BrowserHtmlSearchProvider"
import { type BrowserSearchPageLoader, PuppeteerBrowserSearchPageLoader } from "./BrowserSearchPageLoader"
import { localSearchDescriptors } from "./LocalSearchProvider"

export class BingSearchProvider extends BrowserHtmlSearchProvider {
    readonly descriptor = localSearchDescriptors.bing
    protected readonly selectors = {
        result: "li.b_algo",
        link: "h2 a",
        snippet: ".b_caption p",
    }

    constructor(pageLoader: BrowserSearchPageLoader = new PuppeteerBrowserSearchPageLoader()) {
        super(pageLoader)
    }

    protected buildSearchUrl(query: string): string {
        const url = new URL("https://www.bing.com/search")
        url.searchParams.set("q", query)
        return url.toString()
    }
}

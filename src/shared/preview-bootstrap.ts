import type { InlinePreview } from "./preview"

/**
 * This exact script is hash-allowed by the Webview CSP. It must never process a
 * payload in the host document. Only an opaque, script-only srcdoc may run it.
 * Keep source text out of both the bootstrap and the Webview DOM.
 */
export const PREVIEW_BOOTSTRAP = `(() => {
    if (window.origin !== 'null' || location.href !== 'about:srcdoc' || window === window.parent) return;
    const input = JSON.parse(document.getElementById('payload').textContent);
    const assets = new Map([...input.styles, ...input.scripts].map(file => [file.path, file.content]));
    function asset(reference, extension) {
        const root = 'https://preview.invalid';
        try {
            const url = new URL(reference, root);
            const path = decodeURIComponent(url.pathname.slice(1));
            if (url.origin === root && path.toLowerCase().endsWith(extension)) return assets.get(path);
        } catch { /* Invalid references are not resources. */ }
    }
    const page = new DOMParser().parseFromString(input.html, 'text/html');
    const scripts = [];
    for (const node of page.querySelectorAll('base, meta[http-equiv], iframe, frame, object, embed')) node.remove();
    for (const link of page.querySelectorAll('link')) {
        const css = link.relList.contains('stylesheet') && asset(link.getAttribute('href'), '.css');
        if (css) {
            const style = page.createElement('style');
            style.textContent = css;
            link.replaceWith(style);
        } else link.remove();
    }
    for (const node of page.querySelectorAll('script')) {
        const type = (node.getAttribute('type') || '').trim().toLowerCase();
        if (type && !['module', 'text/javascript', 'application/javascript'].includes(type)) continue;
        const source = node.hasAttribute('src') ? asset(node.getAttribute('src'), '.js') : node.textContent;
        if (source) scripts.push(source);
        node.remove();
    }
    for (const node of page.querySelectorAll('*')) {
        for (const name of node.getAttributeNames()) {
            const value = node.getAttribute(name);
            if (/^on/i.test(name)) {
                node.removeAttribute(name);
                node[name] = new Function('event', value);
            } else if (/^(target|action|formaction|autoplay|autofocus|ping|download)$/i.test(name) ||
                (/^(href|xlink:href)$/i.test(name) && !value.startsWith('#'))) node.removeAttribute(name);
        }
    }
    document.head.append(...page.head.childNodes);
    document.body.replaceWith(page.body);
    for (const source of scripts) (0, eval)(source);
})();`

/**
 * Scrollbar treatment for opaque preview documents.
 *
 * A preview frame is a separate document: the Webview's scrollbar rules do not reach it, so an
 * inner scroll fell back to the OS light scrollbar. Keep the same thin, translucent scrollbar the
 * Webview uses as its fallback, in a frame a theme cannot tint.
 */
export const PREVIEW_BASE_STYLE =
    "html,body{margin:0}" +
    "*{scrollbar-width:thin;scrollbar-color:rgba(121,121,121,0.45) transparent}" +
    "*::-webkit-scrollbar{width:8px;height:8px}" +
    "*::-webkit-scrollbar-track{background:transparent}" +
    "*::-webkit-scrollbar-thumb{background:rgba(121,121,121,0.45);border-radius:4px}" +
    "*::-webkit-scrollbar-thumb:hover{background:rgba(121,121,121,0.65)}"

/** The nonce belongs only to the child policy, never to the Webview. */
export function interactiveDocument(input: Extract<InlinePreview, { kind: "html" }>, nonce: string): string {
    const policy = `default-src 'none'; script-src 'nonce-${nonce}' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'`
    const payload = JSON.stringify(input).replaceAll("<", "\\u003c")
    return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="referrer" content="no-referrer"><style>${PREVIEW_BASE_STYLE}</style><body><script type="application/json" id="payload">${payload}</script><script nonce="${nonce}">${PREVIEW_BOOTSTRAP}</script>`
}

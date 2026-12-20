// The editor runs this fixed script, not the sources it converts to a browser document.
export const previewFrameScript = `
const previewPolicy = "default-src 'none'; script-src data:; style-src 'unsafe-inline' data:; img-src data:; media-src data:; frame-src 'none'; base-uri 'none'; form-action 'none'";
const virtualRoot = 'https://preview.invalid/';
function dataResource(type, content) {
    return 'data:' + type + ';charset=utf-8,' + encodeURIComponent(content.toWellFormed());
}
function previewAsset(assets, reference, extension) {
    const url = new URL(reference, virtualRoot);
    const path = decodeURIComponent(url.pathname.slice(1));
    if (url.origin !== new URL(virtualRoot).origin || !path.endsWith(extension) || !assets.has(path)) {
        throw new Error('resource_missing');
    }
    return assets.get(path);
}
function previewFrame(saved, caption) {
    const assets = new Map(saved.map(file => [file.path, file.content]));
    const entry = assets.get('index.html');
    if (entry === undefined) throw new Error('entry_missing');
    const page = new DOMParser().parseFromString(entry, 'text/html');
    for (const element of page.querySelectorAll('base, meta[http-equiv], iframe, frame, object, embed')) element.remove();
    const policy = page.createElement('meta');
    policy.httpEquiv = 'Content-Security-Policy';
    policy.content = previewPolicy;
    page.head.prepend(policy);
    for (const node of page.querySelectorAll('script')) {
        const type = node.type.trim().toLowerCase();
        if (type && type !== 'module' && type !== 'text/javascript' && type !== 'application/javascript') continue;
        const code = node.hasAttribute('src') ? previewAsset(assets, node.getAttribute('src'), '.js') : node.textContent;
        node.textContent = '';
        node.src = dataResource('text/javascript', code);
    }
    for (const node of page.querySelectorAll('link[rel~="stylesheet"][href]')) {
        node.href = dataResource('text/css', previewAsset(assets, node.getAttribute('href'), '.css'));
    }
    const frame = document.createElement('iframe');
    frame.title = caption;
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    frame.srcdoc = '<!doctype html>' + page.documentElement.outerHTML;
    return frame;
}
`

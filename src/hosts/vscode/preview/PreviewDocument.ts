import { previewFrameScript } from "./PreviewFrame"

/** Editor chrome owns the VS Code bridge; generated scripts run only in the preview frame. */
export function previewDocument(nonce: string): string {
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' data:; style-src 'unsafe-inline' data:; img-src data:; media-src data:; frame-src about:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style nonce="${nonce}">
body { box-sizing: border-box; height: 100vh; margin: 0; padding: 10px; display: flex; flex-direction: column; color: var(--vscode-foreground); background: var(--vscode-editor-background); font: var(--vscode-font-size, 13px) var(--vscode-font-family, sans-serif); }
h1 { font-size: 1.1em; margin: 0 0 8px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
body > :not(main) { flex: none; }
main { flex: 1; min-height: 0; }
html:has(> body.vscode-light), html:has(> body.vscode-high-contrast-light) { color-scheme: light; }
html:has(> body.vscode-dark), html:has(> body.vscode-high-contrast) { color-scheme: dark; }
header, nav { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 12px; }
button, select { font: inherit; min-block-size: 26px; border: 1px solid var(--vscode-contrastBorder, transparent); border-radius: 2px; }
select { color: var(--vscode-dropdown-foreground); background: var(--vscode-dropdown-background); border-color: var(--vscode-dropdown-border, var(--vscode-contrastBorder, transparent)); max-inline-size: min(42vw, 240px); }
button { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); padding: 3px 10px; border-color: var(--vscode-button-border, var(--vscode-contrastBorder, transparent)); }
button:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
button:disabled, select:disabled { opacity: .55; }
button:focus-visible, select:focus-visible, textarea:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
.primary { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
.primary:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
.version-control { display: inline-flex; align-items: center; gap: 4px; }
nav button, .icon-button { background: transparent; color: var(--vscode-icon-foreground, var(--vscode-foreground)); border-color: var(--vscode-contrastBorder, transparent); border-radius: 4px; }
nav button:hover:not(:disabled), .icon-button:hover:not(:disabled) { background: var(--vscode-toolbar-hoverBackground); }
nav button[aria-pressed="true"] { background: var(--vscode-toolbar-activeBackground, var(--vscode-toolbar-hoverBackground)); border-color: var(--vscode-contrastActiveBorder, transparent); }
.icon-button { display: inline-grid; place-items: center; padding: 0; inline-size: 26px; }
#runToggle:not([data-running="true"]) [data-glyph="stop"], #runToggle[data-running="true"] [data-glyph="play"] { display: none; }
main[data-view="split"] { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); grid-template-rows: minmax(0, 1fr); gap: 10px; }
textarea { display: block; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); width: 100%; height: 100%; min-height: 0; box-sizing: border-box; resize: none; padding: 10px; color: var(--vscode-editor-foreground); background: var(--vscode-editor-background); border: 1px solid var(--vscode-editorGroup-border); }
#preview { box-sizing: border-box; inline-size: 100%; block-size: 100%; min-inline-size: 0; min-block-size: 0; overflow: auto; }
#preview.mobile { inline-size: min(100%, 390px); margin-inline: auto; }
#preview :is(iframe, img, video) { display: block; inline-size: 100%; block-size: 100%; object-fit: contain; border: 0; }
#preview iframe { background: white; }
[hidden] { display: none !important; }
#status { color: var(--vscode-descriptionForeground); margin: 0 0 8px; overflow-wrap: anywhere; }
#status:empty { display: none; }
@media (max-width: 720px) { main[data-view="split"] { grid-template-columns: minmax(0, 1fr); grid-template-rows: repeat(2, minmax(0, 1fr)); } }
</style>
</head>
<body>
<h1 id="title"></h1>
<header>
<div class="version-control">
    <label><span id="versionLabel"></span> <select id="versions"></select></label>
    <button id="continueVersion" class="icon-button" type="button" disabled>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" aria-hidden="true">
            <path d="M7 5.5l2-2a2.45 2.45 0 0 1 3.5 3.5l-2 2m-1.5 1.5-2 2A2.45 2.45 0 0 1 3.5 9l2-2m.5 3 4-4"/>
        </svg>
    </button>
</div>
<label><span id="fileLabel"></span> <select id="files"></select></label>
<button id="save" class="primary" disabled></button><button id="draft" hidden></button>
<button id="publish" disabled></button><button id="derive" hidden></button>
</header>
<nav id="controls">
<button id="sourceView" aria-pressed="true"></button><button id="previewView" aria-pressed="false"></button><button id="splitView" aria-pressed="false"></button>
<button id="desktop" aria-pressed="true"></button><button id="mobile" aria-pressed="false"></button>
<button id="runToggle" class="icon-button" type="button" aria-controls="preview" disabled>
    <svg data-glyph="play" width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <path d="M5 3.5v9l7-4.5z"/>
    </svg>
    <svg data-glyph="stop" width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <rect x="4" y="4" width="8" height="8" rx="1"/>
    </svg>
</button>
</nav>
<p id="status" role="status" aria-live="polite"></p>
<main id="layout" data-view="source">
<textarea id="source" spellcheck="false" readonly></textarea>
<section id="preview" hidden></section>
</main>
<script nonce="${nonce}">
'use strict';
const api = acquireVsCodeApi();
const channel = ${JSON.stringify(nonce)};
const el = id => document.getElementById(id);
${previewFrameScript}
let epoch = -1;
let labels;
let canRun = false;
let saved = [];
let files = [];
let selectedVersion;
let editable = false;
let onLatest = false;
let busy = false;
function post(kind, detail = {}) { api.postMessage({ kind, epoch, ...detail }); }
function options(select, list, label, selected) {
    select.replaceChildren(...list.map(value => {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label(value);
        option.selected = value === selected;
        return option;
    }));
}
function setView(view) {
    el('layout').dataset.view = view;
    el('source').hidden = view === 'preview';
    el('preview').hidden = view === 'source';
    if (view === 'source') el('preview').querySelector('video')?.pause();
    for (const item of ['source', 'preview', 'split']) el(item + 'View').setAttribute('aria-pressed', String(item === view));
}
function setViewport(mobile) {
    el('preview').classList.toggle('mobile', mobile);
    el('desktop').setAttribute('aria-pressed', String(!mobile));
    el('mobile').setAttribute('aria-pressed', String(mobile));
}
function showFile() {
    el('source').value = files.find(file => file.path === el('files').value)?.content ?? '';
}
function showFiles(next) {
    const selected = el('files').value;
    files = next;
    options(el('files'), files.map(file => file.path), value => value, selected);
    showFile();
}
function setBusy(value) {
    busy = value;
    el('source').readOnly = busy || !editable;
    el('save').disabled = busy;
    el('files').disabled = busy;
    updateVersionActions();
    el('versions').disabled = busy;
    el('draft').disabled = busy;
    el('continueVersion').disabled = busy;
    el('runToggle').disabled = !canRun || busy;
}
function showRunControl(running) {
    const button = el('runToggle');
    button.dataset.running = String(running);
    const label = running ? labels.controls.stop : labels.controls.run;
    button.setAttribute('aria-label', label);
    button.title = canRun ? label : labels.unavailable;
}
function stopPreview() {
    el('preview').textContent = canRun ? labels.idle : labels.unavailable;
    showRunControl(false);
}
function showMedia(media, title) {
    const target = el('preview');
    setView('preview');
    if (!media.src) {
        target.textContent = labels.mediaFailed;
        return;
    }
    // Keep SVG in image mode: neither its markup nor its scripts enter the editor DOM.
    const video = media.format === 'mp4' || media.format === 'webm';
    const node = document.createElement(video ? 'video' : 'img');
    if (video) {
        node.controls = true;
        node.playsInline = true;
        node.preload = 'metadata';
        node.setAttribute('aria-label', title);
    } else {
        node.alt = title;
    }
    node.addEventListener('error', () => {
        if (target.contains(node)) target.textContent = labels.mediaFailed;
    }, { once: true });
    target.replaceChildren(node);
    node.src = media.src;
}
function runSelected() {
    if (!canRun || busy) return;
    try {
        el('preview').replaceChildren(previewFrame(saved, labels.controls.previewView));
        if (el('layout').dataset.view === 'source') setView('preview');
        showRunControl(true);
    } catch (error) {
        stopPreview();
        el('status').textContent = error.message === 'entry_missing' ? labels.entryMissing : labels.resourceMissing;
    }
}
function hasChanges() {
    return files.some((file, index) => saved[index]?.content !== file.content);
}
function updateVersionActions() {
    const disabled = busy || !editable || !hasChanges();
    el('publish').disabled = disabled || !onLatest;
    el('derive').disabled = disabled || onLatest;
}
function applyEdits(derive) {
    if (!editable || busy || !hasChanges()) return;
    setBusy(true);
    post('publish', { derive });
}
function changeFile() {
    const file = files.find(file => file.path === el('files').value);
    if (!file) return;
    file.content = el('source').value;
    updateVersionActions();
    post('edit', { path: file.path, content: file.content });
}
window.addEventListener('message', ({ data }) => {
    if (data?.channel !== channel) return;
    if (data.kind === 'status' && data.epoch === epoch) {
        el('status').textContent = data.text;
        el('versions').value = selectedVersion ?? '';
        if (!data.writable) {
            editable = false;
            el('derive').hidden = true;
            el('draft').hidden = true;
            showFiles(saved.map(file => ({ ...file })));
        }
        setBusy(false);
        return;
    }
    if (data.kind !== 'document' || data.epoch <= epoch) return;
    epoch = data.epoch;
    labels = data.labels;
    canRun = !data.media && data.framework === 'html';
    el('runToggle').hidden = !!data.media;
    const otherDraft = !!data.draftBaseId && data.draftBaseId !== data.versionId;
    selectedVersion = data.versionId;
    editable = data.writable && !otherDraft;
    onLatest = data.versionId === data.versions.at(-1);
    for (const [id, text] of Object.entries(labels.controls)) {
        if (id !== 'run' && id !== 'stop') el(id).textContent = text;
    }
    for (const [id, text] of Object.entries(labels.hints)) {
        el(id).title = text;
        el(id).setAttribute('aria-label', text);
    }
    el('source').setAttribute('aria-label', labels.controls.sourceView);
    el('preview').setAttribute('aria-label', labels.controls.previewView);
    el('title').textContent = data.title;
    stopPreview();
    el('status').textContent = otherDraft ? labels.otherDraft : (data.writable ? '' : labels.readOnly);
    el('draft').hidden = !otherDraft;
    el('derive').hidden = !editable || onLatest;
    el('publish').hidden = editable && !onLatest;
    saved = data.files;
    options(el('versions'), data.versions.slice().reverse(), value => value.slice(0, 8), data.versionId);
    showFiles((data.draftFiles ?? saved).map(file => ({ ...file })));
    setBusy(false);
    if (data.media) showMedia(data.media, data.title);
    else if (canRun && data.writable && !data.draftBaseId && epoch === 0) runSelected();
    else if (data.draftBaseId && el('layout').dataset.view === 'preview') setView('source');
});
el('files').addEventListener('change', showFile);
el('versions').addEventListener('change', () => {
    setBusy(true);
    post('select', { versionId: el('versions').value });
});
el('source').addEventListener('input', changeFile);
el('draft').addEventListener('click', () => {
    setBusy(true);
    post('draft');
});
el('continueVersion').addEventListener('click', () => {
    setBusy(true);
    post('continueVersion');
});
el('save').addEventListener('click', () => {
    if (busy || !el('files').value) return;
    setBusy(true);
    post('save', { path: el('files').value });
});
el('publish').addEventListener('click', () => applyEdits(false));
el('derive').addEventListener('click', () => applyEdits(true));
el('sourceView').addEventListener('click', () => setView('source'));
el('previewView').addEventListener('click', () => setView('preview'));
el('splitView').addEventListener('click', () => setView('split'));
el('desktop').addEventListener('click', () => setViewport(false));
el('mobile').addEventListener('click', () => setViewport(true));
el('runToggle').addEventListener('click', () => {
    if (el('preview').querySelector('iframe')) stopPreview();
    else runSelected();
});
post('ready');
</script>
</body>
</html>`
}

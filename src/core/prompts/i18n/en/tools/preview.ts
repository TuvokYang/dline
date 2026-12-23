export default {
    renderDescription:
        "Show an image, SVG, video or interactive HTML preview in chat using exactly one of content, path or change. Return the saved preview and version IDs. The user opens the editor from the card. No external resources, host commands or automatic video playback. To read a published revision instead, supply both preview_id and version_id, optionally with a virtual path. Only this task's published files are readable; linked videos expose metadata only.",
    contentInstruction:
        "A complete HTML document or SVG source, or a PNG, SVG, MP4 or WebM data URL (base64). Maximum 256 KiB. Use change for multiple virtual files or revisions.",
    fileInstruction:
        "With both IDs: a virtual file in that revision; omit to list files. Without IDs: a workspace-relative .html, .htm, .svg or .png snapshot (256 KiB encoded), or a linked .mp4 or .webm (up to 1 GB). Linked files must remain accessible and play their current contents.",
    changeInstruction:
        'JSON string. For standalone media use {"kind":"create","title":"…","framework":"html","files":[{"path":"plot.svg","content":"<svg …>…</svg>"}]}. Supply exactly one .svg (SVG source or data URL), .png, .mp4 or .webm (matching base64 data URL); 256 KiB per encoded file. For a page use index.html and local JS/CSS files. React, Vue and Angular source may be saved using "react", "vue" or "angular" instead of "html" but not run. To update: {"kind":"update","previewId":"…","baseId":"…","edits":[{"kind":"add|replace|delete","path":"…","content":"…"}]}. Choose one edit kind; omit content for delete. Use relative virtual paths with / separators. Omitted files are inherited. Use the latest base, or set "derive":true only to branch from an older version.',
    previewInstruction: "Read only: the previewId returned by preview. Requires version_id.",
    versionInstruction: "Read only: the exact versionId returned by preview. Requires preview_id.",
    startInstruction: "Read only: the first line, starting at 1. Requires a virtual path and both IDs.",
    endInstruction:
        "The last line to read, inclusive. Only valid with path, and at most 200 lines per read. Large text may be truncated.",
} as const

export default {
    renderDescription:
        "Save a versioned PNG, SVG, video, HTML page or UI source in this task. Returns preview and version IDs and adds a chat card. No workspace access, host commands or external URLs. Saving does not open the editor unless requested.",
    changeInstruction:
        'JSON string. For standalone media use {"kind":"create","title":"…","framework":"html","files":[{"path":"plot.svg","content":"<svg …>…</svg>"}]}. Supply exactly one .svg (SVG source or data URL), .png, .mp4 or .webm (matching base64 data URL); 256 KiB per encoded file. For a page use index.html and local JS/CSS files. React, Vue and Angular source may be saved using "react", "vue" or "angular" instead of "html" but not run. To update: {"kind":"update","previewId":"…","baseId":"…","edits":[{"kind":"add|replace|delete","path":"…","content":"…"}]}. Choose one edit kind; omit content for delete. Use relative virtual paths with / separators. Omitted files are inherited. Use the latest base, or set "derive":true only to branch from an older version.',
    runInstruction:
        "Defaults to false. Set true to request opening the new media or running the saved index.html in the isolated desktop viewer, subject to approval. Video playback is user-controlled. run=requested does not prove the content loaded or ran.",
    readDescription:
        "Read the file list or text from an exact published UI preview version in this task. Use the IDs from a saved result. Drafts, host paths, and other tasks cannot be read with this tool.",
    previewInstruction: "The previewId returned by the preview tool.",
    versionInstruction: "The exact versionId returned by the preview tool.",
    pathInstruction: "A relative virtual file path listed in that version. Omit to list files.",
    startInstruction: "The first line to read, starting at 1. Only valid when path is supplied.",
    endInstruction:
        "The last line to read, inclusive. Only valid with path, and at most 200 lines per read. Large text may be truncated.",
} as const

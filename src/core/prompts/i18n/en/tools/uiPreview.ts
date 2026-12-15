export default {
    renderDescription:
        "Save a new UI prototype or source revision for this task, returning the preview and version IDs and adding a chat card. By default this only saves source. You can optionally request playback of the newly published HTML version in the desktop editor. This tool does not run host commands, use host paths, or write to the workspace.",
    changeInstruction:
        'A JSON string. To create: {"kind":"create","title":"…","framework":"html|react|vue|angular","files":[{"path":"index.html","content":"…"}]}. Supply one framework value. To update: {"kind":"update","previewId":"…","baseId":"…","edits":[{"kind":"add|replace|delete","path":"…","content":"…"}]}. Use one edit kind per entry; delete omits content. Paths are relative with / separators. An ordinary update must start at the latest saved version. Set "derive":true only to publish a new version from a deliberately selected older base. Omitted files are inherited.',
    runInstruction:
        "Defaults to false. Set true only to request playback of the saved HTML revision, subject to the tool approval policy. Set up HTML in index.html and keep JavaScript and CSS within the saved files. A result of run=requested means playback was requested, not that scripts ran successfully. To let the user start it from the card, omit run.",
    readDescription:
        "Read the file list or text from an exact published UI preview version in this task. Use the IDs from a saved result. Drafts, host paths, and other tasks cannot be read with this tool.",
    previewInstruction: "The preview ID returned by render_ui.",
    versionInstruction: "The exact saved version ID returned by render_ui.",
    pathInstruction: "A relative virtual file path listed in that version. Omit to list files.",
    startInstruction: "The first line to read, starting at 1. Only valid when path is supplied.",
    endInstruction:
        "The last line to read, inclusive. Only valid with path, and at most 200 lines per read. Large text may be truncated.",
} as const

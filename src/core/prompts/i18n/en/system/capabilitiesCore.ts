// English core-capabilities prompts — key-value pairs only, no code logic.

const cardMarkdown = `- Chat cards (including replies, plans, reports and completion results) render Markdown. Use a closed \`svg\` fence for SVG source, or \`![description](data:image/png;base64,…)\` with actual PNG, SVG (image/svg+xml), WebM (video/webm) or MP4 (video/mp4) data. Video has playback controls. Do not invent media data. Raw HTML is not rendered.`

const prompts: Record<string, string> = {
    main: `CAPABILITIES

- Use only tools and capabilities explicitly exposed for the current request. Do not invent, imply, or rely on hidden capabilities.
- Treat each active tool descriptor as the source of truth for its parameters, side effects, approval behavior, and output.
- Runtime capability catalogs may list Skills, Workflows, MCP resources, or Subagents below. Match the task to advertised descriptions, use the exact advertised name, load an item only through its exposed loader, and do not reload instructions already supplied in a named \`<skill>\` or \`<workflow>\` block.
- Prefer repository evidence over assumptions: inspect relevant files, definitions, references, and tests before changing behavior.@BROWSER_CAPABILITIES@@WEB_TOOLS_CAPABILITIES@
- Markdown supports fenced \`latex\`, \`math\`, or \`tex\` blocks for formulas and fenced \`mermaid\` blocks for diagrams. Do not use \`$...$\` delimiters for rendered math.
${cardMarkdown}`,
    lite: `CAPABILITIES

- Use only tools and capabilities explicitly exposed for the current request. Do not invent, imply, or rely on hidden capabilities.
- Treat each active tool descriptor as the source of truth for its parameters, side effects, approval behavior, and output.
- Runtime capability catalogs may list additional resources below. Follow only the guidance actually shown for the current profile.
- Prefer repository evidence over assumptions and inspect relevant context before changing behavior.@BROWSER_CAPABILITIES@@WEB_TOOLS_CAPABILITIES@
${cardMarkdown}`,
}

export default prompts

import { AssistantMarkup, type ParsedTool } from "./parse-assistant-message"

/** Append-only prose for both provider and subagent streams. A tool separates
 * trimmed paragraphs; keep trailing whitespace until more prose confirms it. */
export class ReplyStream {
    private readonly parser = new AssistantMarkup()
    private whitespace = ""
    private paragraph = false
    private hasText = false

    append(delta: string, onTool?: (tool: ParsedTool) => void): string {
        let added = ""
        this.parser.append(delta, {
            text: (value) => {
                const part = this.paragraph ? value : value.trimStart()
                const body = part.trimEnd()
                if (!body) {
                    this.whitespace += part
                    return
                }
                const prefix = this.paragraph ? this.whitespace : this.hasText ? "\n\n" : ""
                added += prefix + body
                this.whitespace = part.slice(body.length)
                this.paragraph = true
                this.hasText = true
            },
            tool: (tool) => {
                this.whitespace = ""
                this.paragraph = false
                onTool?.(tool)
            },
        })
        // A prose-only consumer never needs to materialize a growing tool body.
        if (onTool) {
            const partial = this.parser.partial()
            if (partial) onTool(partial)
        }
        return added
    }
}

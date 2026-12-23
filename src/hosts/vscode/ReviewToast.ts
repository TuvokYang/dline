import { TaskNoticeRequest_Action as Action, type TaskNoticeCard, type TaskNoticeRequest } from "@shared/proto/dline/ui"

// Keep the shell's two description fields short. Long operations must be read in the owning task.
const MAX_XML_BYTES = 5000
const LINE_CELLS = 32
// The shell ignores hint-maxLines on top-level text, so the task title is clipped to about
// two lines of the toast width before it is written.
const TITLE_CELLS = 90
const MAX_CHOICES = 5
const invalidXml = /[^\t\r\n\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu

function xml(value: string): string {
    return value.replace(invalidXml, "").replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
}

/** Only the question and task title are Markdown. Commands, paths and choices are literal. */
function readable(source: string): string {
    return source
        .replace(/^\s*(?:```[^\n]*|~~~[^\n]*)$/gm, "")
        .replace(/^\s*(?:#{1,6}|>)\s+/gm, "")
        .replace(/^\s*[-+*]\s+/gm, "• ")
        .replace(/!?\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, "$1")
        .replace(/(`+)([^`\n]+)\1|(\*\*|__|~~|\*)([^\n]+?)\3/g, "$2$4")
        .replace(/\s+/g, " ")
        .trim()
}

function fitsApproval(value: string): boolean {
    if (!value.trim() || value !== value.replace(invalidXml, "") || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return false
    let cells = 0
    for (const char of value) cells += char.charCodeAt(0) < 128 ? 1 : 2
    return cells <= 2 * LINE_CELLS
}

/** Clip a title to a cell budget, ending with an ellipsis when anything was cut. */
function clipCells(value: string, limit: number): string {
    let cells = 0
    let clipped = ""
    for (const char of value) {
        const size = char.charCodeAt(0) < 128 ? 1 : 2
        if (cells + size > limit) return `${clipped.trimEnd()}…`
        cells += size
        clipped += char
    }
    return clipped
}

export interface NoticeContent {
    xml: string
    title: string
    body: string
    buttons?: { id: string; label: string }[]
}

export interface ReviewToast extends NoticeContent {
    kind: "question" | "approval" | "focus"
    choices: number
}

export interface ToastActivation {
    action: string
    text: string
    choice?: string
    replyMode?: string
}

export function reviewToast(card: TaskNoticeCard, language: string, platform: NodeJS.Platform): ReviewToast {
    const zh = language === "zh-CN"
    const question = card.question !== undefined
    const status = question ? (zh ? "待回复" : "Reply needed") : zh ? "待批准" : "Approval needed"
    const title = [status, card.workspace.slice(0, 80), readable(card.taskTitle.slice(0, 240))].filter(Boolean).join(" · ")
    const context = [card.workspace.slice(0, 80), card.taskId.slice(0, 40)].filter(Boolean).join(" · ")
    const subject = readable(card.taskTitle.slice(0, 240))
    const render = (lines: string[], actions = "") => {
        // The shell inserts its own "app name / New notification" title block when the binding
        // has no top-level text, ignores hint-maxLines there, and always puts a large margin
        // before an adaptive group. Keep context and task title in the first top-level text
        // (a newline stacks them tightly, and the title is clipped to two lines here) with the
        // status and the request in the group below it, where hint-style still applies.
        const title = subject ? clipCells(subject, TITLE_CELLS) : ""
        const heading = `<text>${xml([context, title].filter(Boolean).join("\n") || status)}</text>`
        const closing = context || title ? `<text hint-style="base" hint-wrap="true">${xml(status)}</text>` : ""
        const parts = [closing, ...lines.map((line) => `<text hint-style="caption" hint-wrap="true">${xml(line)}</text>`)].join(
            "",
        )
        const visual = `${heading}<group><subgroup>${parts}</subgroup></group>`
        return `<toast launch="focus" duration="long"><visual><binding template="ToastGeneric">${visual}</binding></visual>${actions}</toast>`
    }
    const instruction = zh ? "点击通知，在原任务中查看完整内容并处理。" : "Open the original task to review the full request."
    const focus = (): ReviewToast => ({ xml: render([instruction]), title, body: instruction, kind: "focus", choices: 0 })
    let payload: string
    let body: string
    if (card.question !== undefined) {
        if (card.options.length < 2 || card.options.length > MAX_CHOICES || card.question.length > MAX_XML_BYTES) return focus()
        if (
            card.options.some(
                (option) => !option.trim() || option.length > MAX_XML_BYTES || option !== option.replace(invalidXml, ""),
            )
        )
            return focus()
        const prompt = readable(card.question)
        if (!prompt) return focus()
        if (platform !== "win32") {
            // Button-only surfaces must not silently omit an option or shorten an answer.
            if (card.options.length > 3 || !card.options.every(fitsApproval) || !fitsApproval(prompt)) return focus()
            const buttons = card.options.map((label, index) => ({ id: `choice:${index}`, label }))
            if (platform === "darwin") buttons.push({ id: "reply-text", label: zh ? "文字回复" : "Reply with text" })
            return { xml: "", title, body: prompt, buttons, kind: "question", choices: card.options.length }
        }
        body = prompt
        const items = card.options.map((label, index) => `<selection id="${index}" content="${xml(label)}"/>`).join("")
        // Windows caps each selector at five entries. Never displace an original answer.
        const full = card.options.length === MAX_CHOICES
        const textOnly = `<selection id="text" content="${zh ? "仅文字" : "Text only"}"/>`
        const selection = `<input id="choice" type="selection" defaultInput="0">${items}${full ? "" : textOnly}</input>`
        const mode = full
            ? `<input id="replyMode" type="selection" defaultInput="choice"><selection id="choice" content="${zh ? "选项及补充说明" : "Choice and optional note"}"/>${textOnly}</input>`
            : ""
        const note = `<input id="note" type="text" placeHolderContent="${zh ? "回复或补充说明（可选）" : "Reply or add details (optional)"}"/>`
        // Keep Send independent of the text box so a choice alone is sufficient.
        const reply = `<action content="${zh ? "发送" : "Send"}" arguments="reply"/>`
        payload = render([prompt], `<actions>${selection}${mode}${note}${reply}</actions>`)
    } else {
        const lines = card.command !== undefined ? [card.directory ?? "", card.command] : [card.tool ?? "", card.detail ?? ""]
        if (card.reason || !lines.every(fitsApproval)) return focus()
        body = lines.join("\n")
        if (platform !== "win32") {
            const buttons = [
                { id: "reject", label: zh ? "拒绝" : "Reject" },
                { id: "approve", label: zh ? "批准" : "Approve" },
            ]
            return { xml: "", title, body, buttons, kind: "approval", choices: 0 }
        }
        const note = `<input id="note" type="text" placeHolderContent="${zh ? "补充说明（可选）" : "Additional details (optional)"}"/>`
        const reject = `<action content="${zh ? "拒绝" : "Reject"}" arguments="reject"/>`
        const approve = `<action content="${zh ? "批准" : "Approve"}" arguments="approve"/>`
        payload = render(lines, `<actions>${note}${reject}${approve}</actions>`)
    }
    if (Buffer.byteLength(payload) > MAX_XML_BYTES) return focus()
    return { xml: payload, title, body, kind: question ? "question" : "approval", choices: card.options.length }
}

/** Completion and delivery fallback are navigation-only; never put decisions in a legacy template. */
export function textToast(title: string, body: string): ReviewToast {
    const heading = xml(title.slice(0, 100))
    const message = xml(body.slice(0, 600))
    return {
        kind: "focus",
        choices: 0,
        title: title.slice(0, 100),
        body: body.slice(0, 600),
        xml: `<toast launch="focus"><visual><binding template="ToastText02"><text id="1">${heading}</text><text id="2">${message}</text></binding></visual></toast>`,
    }
}

/** Never accept a target, a choice label or a decision not offered by this exact toast. */
export function toastRequest(id: string, toast: ReviewToast, input: ToastActivation): TaskNoticeRequest | undefined {
    const { action, choice, text, replyMode } = input
    if (action === "focus") return { id, action: Action.FOCUS }
    if (toast.buttons) {
        if (choice !== undefined || replyMode !== undefined || !toast.buttons.some((button) => button.id === action)) return
        if (action === "reply-text") return text.trim() ? { id, action: Action.REPLY, text } : undefined
        if (text) return
        if (action.startsWith("choice:")) return { id, action: Action.REPLY, option: Number(action.slice(7)) }
    }
    if (toast.kind === "approval" && choice === undefined && replyMode === undefined) {
        if (action === "reject") return { id, action: Action.REJECT, text }
        if (action === "approve") return { id, action: Action.APPROVE, text }
    }
    if (toast.kind !== "question" || action !== "reply") return
    const full = toast.choices === MAX_CHOICES
    if (!full && replyMode !== undefined) return
    if ((full ? replyMode : choice) === "text") return text.trim() ? { id, action: Action.REPLY, text } : undefined
    if (full && replyMode !== "choice") return
    if (choice === undefined || !/^\d$/.test(choice) || Number(choice) >= toast.choices) return
    return { id, action: Action.REPLY, option: Number(choice), text }
}

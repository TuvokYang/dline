import { TaskNoticeRequest_Action as Action, type TaskNoticeCard, type TaskNoticeRequest } from "@shared/proto/dline/ui"

// Keep the shell's two description fields short. Long operations must be read in the owning task.
const MAX_XML_BYTES = 5000
const LINE_CELLS = 32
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

export interface ReviewToast {
    xml: string
    kind: "question" | "approval" | "focus"
    choices: number
}

export interface ToastActivation {
    action: string
    text: string
    choice?: string
    replyMode?: string
}

export function reviewToast(card: TaskNoticeCard, language: string): ReviewToast {
    const zh = language === "zh-CN"
    const question = card.question !== undefined
    const status = question ? (zh ? "待回复" : "Reply needed") : zh ? "待批准" : "Approval needed"
    const title = [status, card.workspace.slice(0, 80), readable(card.taskTitle.slice(0, 240))].filter(Boolean).join(" · ")
    const render = (lines: string[], actions = "") => {
        const texts = [title, ...lines].map((line) => `<text>${xml(line)}</text>`).join("")
        return `<toast launch="focus" duration="long"><visual><binding template="ToastGeneric">${texts}</binding></visual>${actions}</toast>`
    }
    const focus = (): ReviewToast => ({
        xml: render([zh ? "点击通知，在原任务中查看完整内容并处理。" : "Open the original task to review the full request."]),
        kind: "focus",
        choices: 0,
    })
    let payload: string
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
        const items = card.options.map((label, index) => `<selection id="${index}" content="${xml(label)}"/>`).join("")
        // Windows caps each selector at five entries. Never displace an original answer.
        const full = card.options.length === MAX_CHOICES
        const textOnly = `<selection id="text" content="${zh ? "仅文字" : "Text only"}"/>`
        const selection = `<input id="choice" type="selection" defaultInput="0">${items}${full ? "" : textOnly}</input>`
        const mode = full
            ? `<input id="replyMode" type="selection" defaultInput="choice"><selection id="choice" content="${zh ? "选项及补充说明" : "Choice and optional note"}"/>${textOnly}</input>`
            : ""
        const note = `<input id="note" type="text" placeHolderContent="${zh ? "回复或补充说明（可选）" : "Reply or add details (optional)"}"/>`
        // Keep Reply independent of the text box so a choice alone is sufficient.
        const reply = `<action content="${zh ? "回复" : "Reply"}" arguments="reply"/>`
        payload = render([prompt], `<actions>${selection}${mode}${note}${reply}</actions>`)
    } else {
        const lines = card.command !== undefined ? [card.directory ?? "", card.command] : [card.tool ?? "", card.detail ?? ""]
        if (card.reason || !lines.every(fitsApproval)) return focus()
        const note = `<input id="note" type="text" placeHolderContent="${zh ? "补充说明（可选）" : "Additional details (optional)"}"/>`
        const reject = `<action content="${zh ? "拒绝" : "Reject"}" arguments="reject"/>`
        const approve = `<action content="${zh ? "批准" : "Approve"}" arguments="approve"/>`
        payload = render(lines, `<actions>${note}${reject}${approve}</actions>`)
    }
    if (Buffer.byteLength(payload) > MAX_XML_BYTES) return focus()
    return { xml: payload, kind: question ? "question" : "approval", choices: card.options.length }
}

/** Never accept a target, a choice label or a decision not offered by this exact toast. */
export function toastRequest(id: string, toast: ReviewToast, input: ToastActivation): TaskNoticeRequest | undefined {
    const { action, choice, text, replyMode } = input
    if (action === "focus") return { id, action: Action.FOCUS }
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

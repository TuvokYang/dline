import type { UiResource } from "../../resource"
import type { en } from "./quickReview.en"

export const zhCN = {
    "quickReview.title": "快速处理",
    "quickReview.close": "关闭通知",
    "quickReview.focus": "聚焦到任务",
    "quickReview.approval": "待授权",
    "quickReview.question": "待回复",
    "quickReview.command": "Dline 想要执行命令",
    "quickReview.tool": ({ tool }) => `Dline 想要使用 ${tool}`,
    "quickReview.allow": "授权",
    "quickReview.deny": "拒绝",
    "quickReview.note": "补充说明",
    "quickReview.placeholder": "补充说明（可选）",
    "quickReview.choose": "输入后单选，或直接单选发送。",
    "quickReview.sending": "正在提交…",
    "quickReview.failure": "未能确认提交结果，请先聚焦任务核对后再重试。",
    "quickReview.approved": "已授权",
    "quickReview.rejected": "已拒绝",
    "quickReview.answered": "已回复",
    "quickReview.resolved": "已在别处处理",
    "quickReview.expired": "请求已失效",
} satisfies UiResource<typeof en>

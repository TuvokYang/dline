import { DLINE_MARK_PATH, DLINE_MARK_VIEW_BOX } from "@shared/brand/dlineMarkPaths"
import type { Meta, StoryObj } from "@storybook/react-vite"
import {
    CircleAlert,
    CircleCheck,
    FileText,
    Folder,
    ListChecks,
    MessageCircleQuestion,
    MessageSquareText,
    Shield,
    X,
} from "lucide-react"
import { type CSSProperties, type ReactElement, useState } from "react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

// Design study only: Windows owns the native toast surface and its controls.
const states = {
    completed: { label: "完成", icon: CircleCheck, color: "#006247" },
    error: { label: "错误", icon: CircleAlert, color: "#a02129" },
    question: { label: "待回复", icon: MessageCircleQuestion, color: "#134c99" },
    approval: { label: "等待授权", icon: Shield, color: "#824200" },
    plan: { label: "计划已完成", icon: ListChecks, color: "#54409a" },
    report: { label: "报告已完成", icon: FileText, color: "#164b8b" },
    answer: { label: "Q&A 已回答", icon: MessageSquareText, color: "#006264" },
}

interface Sample {
    taskId: string
    workspace: string
    state: keyof typeof states
    heading: string
    summary: string
    note: string
}

const samples: Sample[] = [
    {
        taskId: "1797392176908",
        workspace: "dline",
        state: "completed",
        heading: "通知定位",
        summary: "点击通知可回到来源任务。即使切换了聊天页，也能定位到发出通知的消息。",
        note: "10 项测试通过",
    },
    {
        taskId: "1797392241082",
        workspace: "webview-ui",
        state: "error",
        heading: "检查点初始化",
        summary: "创建检查点超时。工作区扫描未能在限定时间内完成。",
        note: "本次未保存文件快照",
    },
    {
        taskId: "1797392313624",
        workspace: "dline",
        state: "question",
        heading: "长路径显示",
        summary: "要为长文件路径添加换行测试吗？测试将覆盖窄侧栏和宽面板。",
        note: "可选：添加测试或保留现状",
    },
]

const interactions: Sample[] = [
    {
        taskId: "1797392450217",
        workspace: "dline",
        state: "approval",
        heading: "运行构建命令",
        summary: "npm run build\n将编译前端并更新本地构建产物。",
        note: "命令尚未执行",
    },
    {
        taskId: "1797392511831",
        workspace: "webview-ui",
        state: "plan",
        heading: "通知样式调整",
        summary: "分三步调整通知。先区分事件图标，再精简正文，最后验证两种尺寸。",
        note: "共 3 步，等待审阅",
    },
    {
        taskId: "1797392634112",
        workspace: "dline",
        state: "report",
        heading: "检查点重试排查",
        summary: "历史视图没有活动的检查点管理器。点击重试会返回失败，但界面忽略了返回值。",
        note: "建议仅在可重试时显示按钮",
    },
    {
        taskId: "1797392780023",
        workspace: "dline",
        state: "answer",
        heading: "Steering 何时生效？",
        summary: "Steering 不会中断当前请求。输入会在下一次组装请求时交给模型。",
        note: "入队确认不代表模型已收到",
    },
]

const inline: CSSProperties = { display: "flex", alignItems: "center", gap: 6, minWidth: 0 }
const singleLine: CSSProperties = { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }

// The curves cross the cards so the blur is visible independently of the glass tint.
const wallpaper = [
    "radial-gradient(ellipse 75% 105% at 108% 125%, #7b91ec 28%, #bcbdfb 63%, #f2eaff 64%, transparent 75%)",
    "radial-gradient(ellipse 88% 115% at -8% -28%, #b9ecfb 40%, #77b5fa 70%, #d1eeff 70.5%, transparent 86%)",
    "radial-gradient(ellipse 65% 120% at 14% 135%, #6eaff6 28%, #7cdbde 58%, #d2f8ff 59%, transparent 79%)",
    "linear-gradient(116deg, #b6e6ff, #9caef5 52%, #efdcff 85%)",
].join(",")

const glass: CSSProperties = {
    minWidth: 0,
    background: "linear-gradient(120deg, rgb(255 255 255 / 60%), rgb(247 252 255 / 35%))",
    backdropFilter: "blur(20px) saturate(125%)",
    border: "1px solid rgb(255 255 255 / 62%)",
    borderRadius: 14,
    boxShadow: "inset 0 1px 0 #ffffff70, 0 8px 24px #243b771a, 0 2px 5px #3248850a",
}

function AppIcon() {
    return (
        <svg aria-hidden="true" height="20" style={{ flexShrink: 0 }} viewBox={DLINE_MARK_VIEW_BOX} width="20">
            <rect fill="#2266ce" height="32" rx="8" width="32" />
            <path d={DLINE_MARK_PATH} fill="white" transform="translate(4 4) scale(.75)" />
        </svg>
    )
}

function NotificationStatus({ state }: Pick<Sample, "state">) {
    const { label, color, icon: Icon } = states[state]
    return (
        <span style={{ ...inline, gap: 4, color, fontWeight: 600, fontSize: 13 }}>
            <Icon aria-hidden="true" size={15} strokeWidth={2.2} />
            {label}
        </span>
    )
}

function NotificationHint({ sample, children }: { sample: Sample; children: ReactElement }) {
    const { icon: TypeIcon, color } = states[sample.state]
    return (
        <Tooltip delayDuration={300}>
            <TooltipTrigger asChild>{children}</TooltipTrigger>
            <TooltipContent
                align="end"
                className="mx-0"
                contentClassName="flex w-full min-w-0 max-h-[calc(var(--radix-tooltip-content-available-height)-2px)] flex-col overflow-y-auto rounded-[inherit] p-0 [overflow-wrap:anywhere]"
                showArrow={false}
                side="top"
                sideOffset={8}
                style={{ ...glass, color: "#17263b", width: "min(320px, var(--radix-tooltip-content-available-width))" }}>
                <strong className="flex items-center gap-1.5 border-b border-white/60 bg-white/25 px-3 py-2 text-[13px]">
                    <TypeIcon aria-hidden="true" className="shrink-0" color={color} size={14} />
                    {sample.heading}
                </strong>
                <span className="px-3 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap">{sample.summary}</span>
                <span className="border-t border-white/60 bg-white/30 px-3 py-2 text-xs">{sample.note}</span>
            </TooltipContent>
        </Tooltip>
    )
}

interface NotificationProps {
    sample: Sample
    compact: boolean
    actions?: { open: () => void; dismiss: () => void }
}

function Notification({ sample, compact, actions }: NotificationProps) {
    const { label } = states[sample.state]
    const firstSentence = sample.summary.trim().split(/(?<=[。！？])|\r?\n/, 1)[0]
    const characters = Array.from(firstSentence)
    const limit = compact ? 18 : 25
    const summary = characters.length > limit ? `${characters.slice(0, limit - 1).join("")}…` : firstSentence
    return (
        <article style={{ ...glass, position: "relative", padding: compact ? "10px 12px" : "12px 16px 14px" }}>
            {actions && (
                <NotificationHint sample={sample}>
                    <button
                        aria-label={`查看来源：${sample.workspace} · Task ${sample.taskId} · ${label} · ${summary}`}
                        className="absolute inset-0 cursor-pointer rounded-[inherit] border-0 bg-transparent hover:bg-white/15 active:bg-white/25"
                        onClick={actions.open}
                        type="button"
                    />
                </NotificationHint>
            )}
            <div style={{ ...inline, fontSize: 12, color: "#364962" }}>
                <AppIcon />
                <span style={{ fontWeight: 600, color: "#26364b" }}>Dline</span>
                <span aria-hidden="true">·</span>
                <Folder aria-hidden="true" size={13} style={{ flexShrink: 0 }} />
                <span style={singleLine}>{sample.workspace}</span>
                {actions ? (
                    <button
                        aria-label="关闭通知"
                        className="relative -my-1 -mr-1 ml-auto grid size-7 shrink-0 cursor-pointer place-items-center rounded-md border-0 bg-transparent p-0 text-inherit hover:bg-white/50"
                        onClick={actions.dismiss}
                        type="button">
                        <X aria-hidden="true" size={15} strokeWidth={1.6} />
                    </button>
                ) : (
                    <X aria-hidden="true" size={15} strokeWidth={1.6} style={{ marginLeft: "auto", flexShrink: 0 }} />
                )}
            </div>
            <div style={{ ...inline, flexWrap: "wrap", gap: 10, marginTop: compact ? 6 : 9 }}>
                <strong style={{ fontSize: compact ? 14 : 15, fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
                    Task {sample.taskId}
                </strong>
                <NotificationStatus state={sample.state} />
            </div>
            <div style={{ ...singleLine, marginTop: 3, fontSize: 13, color: "#273951" }}>{summary}</div>
        </article>
    )
}

const desktop: CSSProperties = {
    background: wallpaper,
    color: "#17263b",
    fontFamily: '"Segoe UI", "Microsoft YaHei UI", sans-serif',
    lineHeight: 1.45,
}

function TaskNotifications({ examples }: { examples: Sample[] }) {
    return (
        <div
            lang="zh-CN"
            style={{
                display: "flex",
                flexWrap: "wrap",
                justifyContent: "center",
                alignItems: "flex-start",
                gap: 24,
                padding: "24px 16px 28px",
                ...desktop,
            }}>
            {[368, 280].map((width) => {
                const compact = width === 280
                return (
                    <section key={width} style={{ width, maxWidth: "100%", minWidth: 0, display: "grid", gap: 12 }}>
                        <div style={{ ...inline, fontSize: 13, color: "#192f54" }}>
                            <b>{compact ? "小型" : "标准"}</b>
                            <span style={{ fontSize: 12 }}>{width} px</span>
                        </div>
                        {examples.map((sample) => (
                            <Notification compact={compact} key={sample.taskId} sample={sample} />
                        ))}
                    </section>
                )
            })}
        </div>
    )
}

function NotifyDemo({ examples }: { examples: Sample[] }) {
    const [popup, setPopup] = useState<Sample | null>(examples[0])
    const [source, setSource] = useState<Sample | null>(null)
    const [compact, setCompact] = useState(false)
    const dismiss = () => setPopup(null)
    const open = () => {
        setSource(popup)
        dismiss()
    }
    return (
        <main className="flex min-h-screen flex-col gap-6 p-4 text-[13px]" lang="zh-CN" style={desktop}>
            <section className="w-full max-w-lg space-y-3 p-4" style={glass}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <strong className="text-base">Dline · 通知交互预览</strong>
                    <label className="flex items-center gap-1.5">
                        <input checked={compact} onChange={(event) => setCompact(event.target.checked)} type="checkbox" />
                        小型通知
                    </label>
                </div>
                <div className="flex flex-wrap gap-2">
                    {examples.map((sample) => (
                        <button
                            className="cursor-pointer rounded-md border border-white/70 bg-white/60 px-3 py-1.5 text-inherit hover:bg-white active:bg-white/40"
                            key={sample.taskId}
                            onClick={() => setPopup(sample)}
                            type="button">
                            {states[sample.state].label}
                        </button>
                    ))}
                </div>
                <div>悬停在通知上查看完整正文，点击模拟跳转。× 仅关闭通知，不执行授权。</div>
                <div aria-live="polite">
                    {source && (
                        <div className="border-t border-white/70 pt-3">
                            <strong>
                                模拟来源 · {source.workspace} · Task {source.taskId}
                            </strong>
                            <div className="mt-1 whitespace-pre-wrap">
                                {states[source.state].label}：{source.summary}
                            </div>
                        </div>
                    )}
                </div>
            </section>
            <div aria-live="polite" className="mt-auto max-w-full self-end" style={{ width: compact ? 280 : 368 }}>
                {popup && <Notification actions={{ open, dismiss }} compact={compact} sample={popup} />}
            </div>
        </main>
    )
}

const meta = {
    title: "Common/Task Notifications",
    component: TaskNotifications,
    parameters: { layout: "fullscreen" },
    globals: { theme: "vs_light" },
    args: { examples: samples },
} satisfies Meta<typeof TaskNotifications>
export default meta

type Story = StoryObj<typeof meta>
export const Overview: Story = {}
export const Interactions: Story = { args: { examples: interactions } }
export const Notify: Story = {
    args: { examples: [...samples, ...interactions] },
    render: (args) => <NotifyDemo {...args} />,
}
export const LongContent: Story = {
    args: {
        examples: [
            {
                ...samples[1],
                workspace: "workspace-with-a-very-long-project-name-for-notification-preview",
                heading: "扩展打包",
                summary: "依赖下载超时，无法完成当前工作区的扩展安装包构建。请检查网络连接，再重新执行构建命令。",
                note: "未生成安装包",
            },
        ],
    },
}

import type { UiLanguage } from "@shared/UiLanguage"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { RotateCcwIcon, ServerIcon } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import { ExtensionStateContext, useExtensionState } from "@/context/ExtensionStateContext"
import { UiLanguageBridge } from "@/i18n/UiLanguageBridge"
import { cn } from "@/lib/utils"
import { QuickReview, type ReviewDecision, type ReviewRequest, type ReviewState } from "./QuickReview"

const samples: ReviewRequest[] = [
    {
        id: "command",
        taskId: "1797684553102",
        workspace: "orders",
        taskTitle: "修复订单导出时日期比用户所在时区早一天的问题",
        checklist: `# 订单导出日期
## 日期转换
- [x] 复现跨午夜的日期偏差
- [x] 按用户时区生成导出日期
## 回归验证
- [ ] 运行订单导出测试
- [ ] 对照导出文件与列表日期`,
        content: {
            kind: "command",
            directory: "D:\\workspace\\orders",
            reason: "运行订单导出测试，检查跨午夜的订单是否归入正确日期。",
            command: "npm run test -- export-orders.spec.ts",
        },
    },
    {
        id: "question",
        taskId: "1797684867259",
        workspace: "storefront",
        taskTitle: "调整订单列表的默认筛选条件，保留用户上次的选择",
        checklist: `# 订单筛选
## 首次访问
- [x] 梳理现有筛选条件
- [ ] 确认默认展示范围
## 后续访问
- [ ] 恢复上次的筛选条件`,
        content: {
            kind: "question",
            prompt: "用户首次打开订单列表时，默认显示哪些订单？",
            options: [
                { id: "pending", label: "仅显示待处理订单" },
                { id: "recent", label: "显示最近 30 天的订单" },
                { id: "all", label: "显示全部订单" },
            ],
        },
    },
]

const scenes = { normal: "正常提交", failure: "首次提交失败", closed: "已处理与失效" }
type Scene = keyof typeof scenes
const outcomes = { approve: "approved", reject: "rejected", reply: "answered" } as const

function NotificationFixture({ scene, local }: { scene: Scene; local: boolean }) {
    const requests = local
        ? samples
        : samples.map(
              (request): ReviewRequest => ({
                  ...request,
                  remote: "SSH · dev-01",
                  content:
                      request.content.kind === "command"
                          ? { ...request.content, directory: "/workspace/orders" }
                          : request.content,
              }),
          )
    const [hidden, setHidden] = useState<string[]>([])
    const [states, setStates] = useState<Record<string, ReviewState>>(
        scene === "closed" ? { command: "expired", question: "resolved" } : {},
    )
    const [receipts, setReceipts] = useState<Record<string, string>>({})
    const [target, setTarget] = useState<ReviewRequest>()
    const timers = useRef(new Map<string, number>())
    useEffect(() => {
        const pending = timers.current
        return () => {
            for (const timer of pending.values()) window.clearTimeout(timer)
            pending.clear()
        }
    }, [])

    function simulate(id: string, decision: ReviewDecision) {
        if (timers.current.has(id)) return
        const fail = scene === "failure" && !states[id]
        setStates((current) => ({ ...current, [id]: "sending" }))
        const timer = window.setTimeout(() => {
            timers.current.delete(id)
            setStates((current) => ({ ...current, [id]: fail ? "failed" : outcomes[decision.action] }))
            if (fail) return
            const request = requests.find((sample) => sample.id === id)
            if (!request) return
            const answer =
                decision.action === "reply" && request.content.kind === "question"
                    ? request.content.options.find((option) => option.id === decision.optionId)?.label
                    : decision.action === "approve"
                      ? "授权"
                      : "拒绝"
            const receipt = [answer, decision.text].filter(Boolean).join(": ")
            setReceipts((current) => ({ ...current, [request.taskId]: receipt }))
        }, 700)
        timers.current.set(id, timer)
    }

    return (
        <>
            <QuickReview
                items={requests.map((request) => ({
                    ...request,
                    state: states[request.id] ?? "waiting",
                    hidden: hidden.includes(request.id),
                }))}
                onDismiss={(id) => setHidden((previous) => [...previous, id])}
                onFocusTask={(id) => setTarget(requests.find((request) => request.id === id))}
                onSubmit={simulate}
            />
            {target && (
                <output className="mt-2 block rounded-md bg-background p-2 text-sm wrap-anywhere">
                    模拟聚焦：{target.taskTitle}
                </output>
            )}
            {hidden.length > 0 && (
                <button className={cn(demoControl, "mt-2")} onClick={() => setHidden([])} type="button">
                    再次显示通知 ({hidden.length})
                </button>
            )}
            {Object.entries(receipts).map(([taskId, receipt]) => (
                <output className="mt-2 block text-sm whitespace-pre-wrap wrap-anywhere" key={taskId}>
                    模拟提交 · {requests.find((item) => item.taskId === taskId)?.workspace} · {receipt}
                </output>
            ))}
        </>
    )
}

const demoControl =
    "inline-flex min-h-7 cursor-pointer items-center gap-1 rounded-sm border border-foreground/15 bg-background px-2 text-xs text-foreground hover:bg-toolbar-hover focus-visible:outline-1 focus-visible:outline-border aria-pressed:border-border aria-pressed:bg-border/10"

interface DemoProps {
    initialScene?: Scene
    narrow?: boolean
    remote?: boolean
}

function ReviewDemo({ initialScene = "normal", narrow = false, remote = false }: DemoProps) {
    const [local, setLocal] = useState(!remote)
    const [scene, setScene] = useState(initialScene)
    const [compact, setCompact] = useState(narrow)
    const [language, setLanguage] = useState<UiLanguage>("zh-CN")
    const [version, setVersion] = useState(0)
    const state = useExtensionState()
    return (
        <main className="min-h-screen bg-code p-3 text-foreground">
            <div className="mx-auto mb-4 flex max-w-[520px] flex-wrap items-center justify-center gap-1.5">
                <span className="mr-1 text-xs">仅模拟</span>
                <button aria-pressed={!local} className={demoControl} onClick={() => setLocal(!local)} type="button">
                    <ServerIcon aria-hidden className="size-3.5" />
                    远程 SSH
                </button>
                <select
                    aria-label="模拟场景"
                    className={demoControl}
                    onChange={(event) => setScene(event.currentTarget.value as Scene)}
                    value={scene}>
                    {Object.entries(scenes).map(([key, value]) => (
                        <option key={key} value={key}>
                            {value}
                        </option>
                    ))}
                </select>
                <button aria-pressed={compact} className={demoControl} onClick={() => setCompact(!compact)} type="button">
                    窄屏
                </button>
                <button className={demoControl} onClick={() => setLanguage(language === "zh-CN" ? "en" : "zh-CN")} type="button">
                    {language === "zh-CN" ? "English" : "中文"}
                </button>
                <button className={demoControl} onClick={() => setVersion((value) => value + 1)} type="button">
                    <RotateCcwIcon aria-hidden className="size-3" />
                    重置
                </button>
            </div>
            <div className={cn("mx-auto w-full", compact ? "max-w-[288px]" : "max-w-[376px]")}>
                <ExtensionStateContext.Provider value={{ ...state, uiLanguage: language }}>
                    <UiLanguageBridge updateDocumentLanguage={false}>
                        <NotificationFixture key={`${local}-${scene}-${version}`} local={local} scene={scene} />
                    </UiLanguageBridge>
                </ExtensionStateContext.Provider>
            </div>
        </main>
    )
}

const meta = {
    title: "Views/Quick Review",
    component: ReviewDemo,
    parameters: { layout: "fullscreen" },
    decorators: [createStorybookDecorator({ uiLanguage: "zh-CN" }, "max-w-none")],
} satisfies Meta<typeof ReviewDemo>
export default meta

type Story = StoryObj<typeof meta>
export const Interactive: Story = {}
export const Remote: Story = { args: { remote: true } }
export const Narrow: Story = { args: { narrow: true } }
export const Retry: Story = { args: { initialScene: "failure" } }
export const Unavailable: Story = { args: { initialScene: "closed" } }

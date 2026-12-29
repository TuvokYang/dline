import type { ApiProfile } from "@shared/proto/dline/profile"
import { readSpawnTask, type SpawnSelection } from "@shared/spawn-task"
import { GitBranchPlusIcon } from "lucide-react"
import type { ReactNode } from "react"
import { Select, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { useSpawnApproval } from "@/task-interaction/SpawnApproval"
import { ComposerMenuTitle, ComposerSelectMenu } from "./input/ComposerMenu"
import { thinkingEffortLabel } from "./input/runtime-presentation"
import { RuntimePicker } from "./input/TaskRuntimeControls"
import NewTaskPreview from "./NewTaskPreview"
import { PreviewDisclosure } from "./PreviewDisclosure"
import { StatusLabel, ToolStatusIcon, toolIcon } from "./ToolPresentation"

function profileLabel(profile: ApiProfile) {
    return profile.name || `${profile.provider}:${profile.modelId}`
}

function SpawnControls() {
    const { t } = useUiTranslation()
    const approval = useSpawnApproval()
    if (!approval) return null
    const { options, profile, loading, unavailable, choice, select, edit, setInvalidBudget } = approval
    if (loading) return <span role="status">{t("chatInput.profile.loading")}</span>
    if (unavailable || !options.length) {
        return <span role="alert">{t(unavailable ? "chatInput.profile.unavailable" : "chatInput.profile.emptyMode")}</span>
    }
    const reasoning = choice?.effort
        ? { kind: "effort" as const, effort: choice.effort }
        : choice?.budgetTokens !== undefined
          ? { kind: "budget" as const, budgetTokens: choice.budgetTokens }
          : undefined
    return (
        <div className="composer-toolbar -mx-1 flex min-w-0 flex-wrap items-center gap-1">
            <div className="min-w-[18.5px] max-w-max flex-[1_1_3rem]" data-chat-input-slot="profile">
                <Select onValueChange={select} value={profile?.id ?? ""}>
                    <SelectTrigger
                        aria-label={t("chatRows.spawn.profile")}
                        className="chat-input-control-outline !h-[18.5px] w-full min-w-0 cursor-pointer gap-1 rounded-sm border-0 px-1 py-0 text-xs font-medium text-foreground shadow-none hover:bg-toolbar-hover focus-visible:ring-0"
                        size="sm">
                        <SelectValue placeholder={t("chatInput.profile.select")}>
                            {profile && <span className="truncate">{profileLabel(profile)}</span>}
                        </SelectValue>
                    </SelectTrigger>
                    <ComposerSelectMenu aria-label={t("chatRows.spawn.profile")} className="w-64">
                        <ComposerMenuTitle>{t("chatRows.spawn.choose")}</ComposerMenuTitle>
                        {options.map((entry) => (
                            <SelectItem className="composer-option cursor-pointer py-2" key={entry.id} value={entry.id}>
                                <span className="flex min-w-0 flex-col wrap-anywhere">
                                    <span>{profileLabel(entry)}</span>
                                    <span className="text-description">{entry.modelId}</span>
                                </span>
                            </SelectItem>
                        ))}
                    </ComposerSelectMenu>
                </Select>
            </div>
            {profile && choice && (
                <RuntimePicker
                    base={profile}
                    key={`${profile.id}:${profile.provider}`}
                    onInvalidBudget={setInvalidBudget}
                    onModel={async (model) => {
                        setInvalidBudget(false)
                        edit({ modelId: model || undefined, effort: undefined, budgetTokens: undefined })
                    }}
                    onReasoning={async (value) => {
                        edit({
                            effort: value.kind === "effort" ? value.effort : undefined,
                            budgetTokens: value.kind === "budget" ? value.budgetTokens : undefined,
                        })
                    }}
                    onTier={async (serviceTier) => edit({ serviceTier })}
                    override={choice.modelId}
                    reasoningOverride={reasoning}
                    serviceTierOverride={choice.serviceTier ? { kind: "tier", tier: choice.serviceTier } : undefined}
                />
            )}
        </div>
    )
}

function SelectionField({ label, children }: { label: string; children: ReactNode }) {
    return (
        <div className="flex min-w-0 items-baseline gap-1.5">
            <dt className="shrink-0 text-sm font-normal">{label}</dt>
            <dd className="m-0 min-w-0 text-sm font-normal wrap-anywhere">{children}</dd>
        </div>
    )
}

function SelectionDetails({ selection }: { selection: SpawnSelection }) {
    const { t } = useUiTranslation()
    const { name, model, level, budget, tier } = selection
    return (
        <dl className="m-0 grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-x-3 gap-y-1">
            <SelectionField label={t("chatRows.spawn.selected")}>{name}</SelectionField>
            <SelectionField label={t("settings.ui.model")}>{model}</SelectionField>
            {level && <SelectionField label={t("chatInput.runtime.effortTitle")}>{thinkingEffortLabel(level, t)}</SelectionField>}
            {budget !== undefined && <SelectionField label={t("chatInput.runtime.budgetTitle")}>{budget} tokens</SelectionField>}
            {tier && <SelectionField label={t("chatInput.tier.title")}>{t(`chatInput.tier.${tier}`)}</SelectionField>}
        </dl>
    )
}

interface SpawnTaskRowProps {
    text?: string
    pending: boolean
    expansion?: { expanded: boolean; onToggle: () => void }
}

export function SpawnTaskRow({ text, pending, expansion }: SpawnTaskRowProps) {
    const { t } = useUiTranslation()
    const { task, mode, context, approved } = readSpawnTask(text)
    const selection = pending ? undefined : approved
    const summary = task?.replace(/\s+/g, " ").trim()
    const status = selection && (
        <span className="inline-flex shrink-0 items-center" role="status">
            <ToolStatusIcon status="completed" />
            <StatusLabel label={t("chatRows.spawn.approved")} status="completed" />
        </span>
    )
    return (
        <PreviewDisclosure
            actions={status}
            bodyClassName="min-h-0 overflow-y-auto overscroll-x-contain"
            expansion={expansion}
            icon={<GitBranchPlusIcon className={toolIcon} />}
            summary={selection ? `${selection.name} · ${summary}` : summary}
            title={t("chatRows.header.spawnTask", { ask: pending })}>
            <NewTaskPreview
                configuration={pending ? <SpawnControls /> : selection && <SelectionDetails selection={selection} />}
                context={context ? [context] : undefined}
                mode={mode}
                task={task || text || ""}
            />
        </PreviewDisclosure>
    )
}

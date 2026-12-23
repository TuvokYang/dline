import { validTaskModel } from "@shared/providers/task-model"
import type { Mode } from "@shared/storage/types"
import { CheckIcon } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { type ModelRefresh, ModelRefreshButton } from "@/components/settings/common/ModelRefreshButton"
import { updateTaskSetting } from "@/components/settings/utils/settingsHandlers"
import { Popover, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { ComposerMenu, ComposerMenuTitle } from "./ComposerMenu"
import { runtimeControlErrorText } from "./runtime-presentation"
import { TaskModelLabel } from "./TaskModelLabel"

type OpenMethod = "pointer" | "keyboard"

interface ModelProps {
    taskId: string
    mode: Mode
    inherited: string
    override?: string
    models: string[]
    refresh: ModelRefresh
    refreshFailed: boolean
    disabled: boolean
}

export function TaskModelControl({ taskId, mode, inherited, override, models, disabled, refresh, refreshFailed }: ModelProps) {
    const { t } = useUiTranslation()
    const [openedBy, setOpenedBy] = useState<OpenMethod>()
    const open = openedBy !== undefined
    const [draft, setDraft] = useState("")
    const [active, setActive] = useState<string>()
    const [intent, setIntent] = useState<string>()
    const [saving, setSaving] = useState(false)
    const [failure, setFailure] = useState<Error>()
    const listId = useId()
    const list = useRef<HTMLDivElement>(null)
    const selected = intent ?? override ?? ""
    const label = selected || inherited || t("chatInput.runtime.model")
    const title = t("chatInput.runtime.modelTitle")
    const query = draft.trim()
    const choices = [...new Set([selected, ...models])].filter(
        (id) => id && (id !== inherited || id === selected) && id.toLowerCase().includes(query.toLowerCase()),
    )
    if (!query) choices.unshift("")
    const activeIndex = active === undefined ? -1 : choices.indexOf(active)
    const locked = disabled || saving

    useEffect(() => {
        if (!saving && intent === (override ?? "")) setIntent(undefined)
    }, [intent, override, saving])

    function changeOpen(method?: OpenMethod) {
        setOpenedBy(method)
        setActive(undefined)
        if (!method && !saving && !failure) setDraft("")
    }

    async function select(model: string) {
        if (locked || (model && !validTaskModel(model))) return
        setIntent(model)
        setSaving(true)
        setFailure(undefined)
        try {
            await updateTaskSetting(taskId, mode === "plan" ? "planModeModelOverride" : "actModeModelOverride", model)
            setDraft("")
            setOpenedBy(undefined)
            setActive(undefined)
        } catch (error) {
            setIntent(undefined)
            setFailure(error instanceof Error ? error : new Error())
        } finally {
            setSaving(false)
        }
    }

    function move(direction: number) {
        if (!choices.length) return
        const index =
            activeIndex < 0
                ? direction > 0
                    ? 0
                    : choices.length - 1
                : (activeIndex + direction + choices.length) % choices.length
        setActive(choices[index])
        list.current?.children[index]?.scrollIntoView({ block: "nearest" })
    }

    return (
        <div className="flex min-w-[18.5px] max-w-32 items-center" data-chat-input-slot="model">
            <Popover onOpenChange={(next) => changeOpen(next ? "pointer" : undefined)} open={open && !disabled}>
                <Tooltip>
                    {!open && <TooltipContent side="top">{t("chatInput.runtime.modelHint", { model: label })}</TooltipContent>}
                    <TooltipTrigger asChild>
                        <PopoverTrigger
                            aria-busy={saving}
                            aria-label={t("chatInput.runtime.model")}
                            className="chat-input-control-outline inline-flex h-[18.5px] min-w-[18.5px] max-w-full cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent px-1 py-0 text-xs text-foreground hover:bg-toolbar-hover disabled:cursor-default disabled:opacity-50 @max-[430px]/composer:px-0"
                            disabled={locked}
                            onKeyDown={(event) => {
                                if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
                                    event.preventDefault()
                                    changeOpen("keyboard")
                                }
                            }}
                            role="combobox"
                            type="button">
                            <TaskModelLabel model={label} overridden={Boolean(selected)} />
                        </PopoverTrigger>
                    </TooltipTrigger>
                </Tooltip>
                <ComposerMenu
                    aria-label={title}
                    className="w-[320px]"
                    onOpenAutoFocus={(event) => {
                        if (openedBy === "pointer") event.preventDefault()
                    }}>
                    <ComposerMenuTitle>{title}</ComposerMenuTitle>
                    <div className="flex items-center gap-1.5 border-b border-foreground/10 p-2">
                        <input
                            aria-activedescendant={activeIndex < 0 ? undefined : `${listId}-${activeIndex}`}
                            aria-autocomplete="list"
                            aria-controls={listId}
                            aria-expanded={true}
                            aria-label={t("settings.ui.modelId")}
                            autoComplete="off"
                            className="ph-no-capture h-7 min-w-0 flex-1 rounded-xs border border-editor-widget-border bg-input-background px-2 text-input-foreground outline-none focus:border-[var(--vscode-focusBorder)]"
                            disabled={locked}
                            onChange={(event) => {
                                setDraft(event.currentTarget.value)
                                setActive(undefined)
                                setFailure(undefined)
                            }}
                            onKeyDown={(event) => {
                                if (event.nativeEvent.isComposing) return
                                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                                    event.preventDefault()
                                    move(event.key === "ArrowDown" ? 1 : -1)
                                } else if (event.key === "Enter") {
                                    event.preventDefault()
                                    event.stopPropagation()
                                    if (activeIndex >= 0) void select(choices[activeIndex])
                                    else if (validTaskModel(query)) void select(query)
                                }
                            }}
                            placeholder={t("chatInput.runtime.modelInput")}
                            role="combobox"
                            spellCheck={false}
                            value={draft}
                        />
                        {query && (
                            <button
                                className="h-7 shrink-0 cursor-pointer rounded-xs bg-button-background px-2 text-button-foreground disabled:cursor-default disabled:opacity-50"
                                disabled={locked || !validTaskModel(query)}
                                onClick={() => void select(query)}
                                type="button">
                                {t("chatInput.runtime.applyModel")}
                            </button>
                        )}
                        <ModelRefreshButton onRefresh={refresh.onRefresh} refreshing={refresh.refreshing} />
                    </div>
                    {refreshFailed && !refresh.refreshing && (
                        <div className="px-2 py-1 text-error" role="alert">
                            {t("chatInput.runtime.refreshFailed")}
                        </div>
                    )}
                    {failure && (
                        <div className="px-2 py-1 text-error wrap-anywhere" role="alert">
                            {runtimeControlErrorText({ kind: "rpc", detail: failure.message }, t)}
                        </div>
                    )}
                    <div
                        aria-label={t("chatInput.runtime.model")}
                        className="max-h-56 overflow-y-auto"
                        id={listId}
                        ref={list}
                        role="listbox">
                        {choices.map((id, index) => (
                            <button
                                aria-selected={id === selected}
                                className={cn(
                                    "composer-option flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left wrap-anywhere",
                                    index === activeIndex && "bg-[var(--composer-selection)]",
                                )}
                                disabled={locked}
                                id={`${listId}-${index}`}
                                key={id}
                                onClick={() => void select(id)}
                                onKeyDown={(event) => {
                                    if (event.key !== "Enter") return
                                    event.preventDefault()
                                    void select(id)
                                }}
                                role="option"
                                type="button">
                                <span className="min-w-0 flex-1">
                                    {id || t("chatInput.runtime.followProfile", { model: inherited })}
                                </span>
                                {id === selected && <CheckIcon aria-hidden className="size-3.5 shrink-0" />}
                            </button>
                        ))}
                    </div>
                </ComposerMenu>
            </Popover>
        </div>
    )
}

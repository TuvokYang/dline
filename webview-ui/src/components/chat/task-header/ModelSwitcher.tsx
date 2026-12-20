import type { ApiProfile } from "@shared/proto/dline/profile"
import { BoxIcon, CheckIcon, ChevronDownIcon, SettingsIcon } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { useApiProfiles } from "@/components/settings/providers/useApiProfiles"
import { updateSetting } from "@/components/settings/utils/settingsHandlers"
import { Popover, PopoverTrigger } from "@/components/ui/popover"
import { Switch } from "@/components/ui/switch"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip"
import { ComposerMenu } from "../input/ComposerMenu"
import type { TransitionDraftComposer, TransitionDraftContent } from "../mode-switch/transitionDraft"
import { ProfileSwitchDialog } from "../profile-switch/ProfileSwitchDialog"
import { useProfileSwitch } from "../profile-switch/useProfileSwitch"
import { ModelProfileTooltip, modelProfileFactsText } from "./ModelProfileTooltip"
import { resolveProfileDisplayState } from "./profileDisplayState"
import { useModelProfileFacts } from "./useModelProfileFacts"

interface ModelSwitcherProps {
    onOpenSettings: () => void
    /** The composer draft a Profile switch carries to a dialog awaiting a reply. */
    draft?: TransitionDraftContent
    /** The composer the draft came from, which lets go of a draft the switch delivered. */
    draftComposer?: TransitionDraftComposer
}

/** Tab labels and their mode mapping */
type ModeTab = "act" | "plan"

interface ProfileMenuRowProps {
    profile: ApiProfile
    selected: boolean
    onSelect: (profileId: string) => void
}

/**
 * One selectable entry in the Profile list.
 *
 * A row's native `title` can only hold plain text, but the facts behind it come
 * from the same hook the toolbar tooltip uses. Resolving them per row keeps a
 * provider-owned capability declaration reading identically in both surfaces
 * instead of the list silently falling back to the Profile's inline metadata.
 */
function ProfileMenuRow({ profile, selected, onSelect }: ProfileMenuRowProps) {
    const { t } = useUiTranslation()
    const name = profile.name || `${profile.provider}:${profile.modelId}` || t("chatInput.profile.unnamed")
    const facts = useModelProfileFacts(profile, name)

    return (
        <div
            aria-selected={selected}
            className="composer-option flex cursor-pointer items-center px-3 py-2 transition-colors"
            onClick={() => onSelect(profile.id)}
            onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") onSelect(profile.id)
            }}
            role="option"
            tabIndex={0}
            title={modelProfileFactsText(facts, t)}>
            {/* Check circle */}
            <div
                className="shrink-0 mr-2 flex items-center justify-center rounded-full"
                style={{
                    width: 16,
                    height: 16,
                    border: selected
                        ? "1px solid var(--vscode-button-background)"
                        : "1px solid var(--vscode-descriptionForeground)",
                    background: selected ? "var(--vscode-button-background)" : "transparent",
                }}>
                {selected && <CheckIcon color="var(--vscode-button-foreground)" size={10} />}
            </div>
            <div className="flex-1 min-w-0">
                <span className="text-xs truncate block" style={{ color: "var(--vscode-foreground)" }} title={name}>
                    {name}
                </span>
                <span className={selected ? "block text-[10px] text-foreground" : "block text-[10px] text-description"}>
                    {profile.usedFor.length > 0
                        ? profile.usedFor
                              .map((usage) => {
                                  if (usage === "act" || usage === "plan") return t(`chatInput.mode.${usage}`)
                                  if (usage === "subagents" || usage === "image" || usage === "speech")
                                      return t(`chatInput.profile.usage.${usage}`)
                                  return usage
                              })
                              .join(", ")
                        : t("chatInput.profile.allModes")}
                </span>
            </div>
        </div>
    )
}

/**
 * Bottom-bar model display. Click opens popover with profile list +
 * check circle radio selection. Supports Act/Plan tabs when
 * planActSeparateModelsSetting is enabled.
 */
const ModelSwitcher: React.FC<ModelSwitcherProps> = ({ onOpenSettings, draft, draftComposer }) => {
    const { t } = useUiTranslation()
    const {
        apiConfiguration,
        mode,
        planActSeparateModelsSetting,
        currentTaskItem,
        taskTitleMessage,
        taskViewState,
        profileSwitch,
    } = useExtensionState()
    const { profiles, loaded, error, addProfile, selectProfile, selectProfiles } = useApiProfiles()
    const [open, setOpen] = useState(false)
    const [activeTab, setActiveTab] = useState<ModeTab>(mode || "act")

    // A completed Task can remain open and accept another turn even when its
    // history item or title message is temporarily absent from the state window.
    const taskId = taskViewState?.taskId
    const hasActiveTask = Boolean(taskId)
    const profileSwitchFlow = useProfileSwitch({ profileSwitch, draft, composer: draftComposer })

    useEffect(() => {
        if (!open) setActiveTab(mode || "act")
    }, [mode, open])

    // Resolve currently selected Profile identity and legacy display name per mode.
    const planProfileId = apiConfiguration?.planModeProfileId
    const planProfileName = apiConfiguration?.planModeProfile
    const actProfileId = apiConfiguration?.actModeProfileId
    const actProfileName = apiConfiguration?.actModeProfile

    // Stable identity remains valid across rename; name is legacy fallback only.
    const currentProfileId = mode === "plan" ? planProfileId : actProfileId
    const currentProfileName = mode === "plan" ? planProfileName : actProfileName
    const displayState = resolveProfileDisplayState(
        {
            profiles,
            loaded,
            error,
            profileId: currentProfileId,
            profileName: currentProfileName,
        },
        t,
    )
    const currentProfile = displayState.kind === "selected" ? displayState.profile : undefined
    const displayLine = displayState.text

    // Identity, provider and declared limits of the bound Profile, resolved from
    // the same effective metadata the request will use. A state that is not a
    // resolved selection (loading, missing, create) reports no Profile facts.
    const tooltipFacts = useModelProfileFacts(currentProfile, displayLine)
    const detailLine = "detail" in displayState && displayState.detail ? displayState.detail : undefined

    // Handle profile selection
    const handleCreateProfile = () => {
        addProfile()
        setOpen(false)
        onOpenSettings()
    }

    // Selection is keyed by stable identity: display names collide across Profiles
    // (one Profile's name can equal another's `provider:modelId` fallback label),
    // so a name-based lookup could rebind the wrong entry.
    const handleSelect = (profileId: string) => {
        const profile = profiles.find((p) => p.id === profileId)
        if (!profile) return
        setOpen(false)

        const targetModes: ModeTab[] = planActSeparateModelsSetting ? [activeTab] : ["plan", "act"]
        if (hasActiveTask) {
            void profileSwitchFlow.requestSwitch(profile.id, targetModes)
            return
        }
        if (planActSeparateModelsSetting) {
            void selectProfile(profile.id, activeTab, taskId, false)
        } else {
            void selectProfiles(profile.id, targetModes, taskId, false)
        }
    }

    // Toggle plan/act separation
    const toggleSeparation = () => {
        updateSetting("planActSeparateModelsSetting", !planActSeparateModelsSetting)
    }

    /**
     * Report whether one Profile owns the binding shown for the current tab.
     *
     * The check mirrors `resolveProfileDisplayState`: stable ID first, current
     * name only as the legacy fallback. An earlier "first visible entry" default
     * could tick a Profile that the header did not display, so an unresolved
     * binding now marks nothing as selected.
     */
    const isSelected = (profile: ApiProfile): boolean => {
        // Unified mode writes the same Profile to both bindings, so reading the plan
        // binding alone avoids two ticks while the two bindings still differ.
        const targetId = planActSeparateModelsSetting && activeTab === "act" ? actProfileId : planProfileId
        const targetName = planActSeparateModelsSetting && activeTab === "act" ? actProfileName : planProfileName
        if (targetId) return targetId === profile.id
        if (targetName) return targetName === profile.name || (profile.legacyNames ?? []).includes(targetName)
        return false
    }

    /**
     * List only the Profiles the current conversational scope can actually use.
     *
     * `usedFor` is the authoritative usage contract, so a Profile reserved for
     * subagents or image generation never belongs in the model selector. An empty
     * `usedFor` means no usage is enabled, matching `validate.ts`, `ApiOptions`,
     * and `SubagentBuilder`; the previous "empty means every mode" reading was the
     * only place in the project that inverted it.
     */
    const visibleProfiles = useMemo(() => {
        const scopedModes: ModeTab[] = planActSeparateModelsSetting ? [activeTab] : ["act", "plan"]
        return profiles.filter(
            (profile) => profile.enabled !== false && scopedModes.some((mode) => profile.usedFor.includes(mode)),
        )
    }, [profiles, planActSeparateModelsSetting, activeTab])

    return (
        <div className="relative flex h-[18.5px] min-w-0 flex-auto items-center">
            <ProfileSwitchDialog
                onCancel={profileSwitchFlow.cancelSwitch}
                onConfirm={profileSwitchFlow.confirmSwitch}
                onRetry={() => {
                    if (profileSwitch?.targetProfile && profileSwitch.targetModes?.length) {
                        void profileSwitchFlow.requestSwitch(profileSwitch.targetProfile, profileSwitch.targetModes)
                    }
                }}
                state={profileSwitch ?? { phase: "idle" }}
            />
            <Popover onOpenChange={setOpen} open={open}>
                <Tooltip>
                    {!open && (
                        <TooltipContent side="top">
                            <div className="flex min-w-0 flex-col gap-1">
                                {detailLine && <span className="break-words whitespace-pre-line">{detailLine}</span>}
                                <ModelProfileTooltip facts={tooltipFacts} />
                            </div>
                        </TooltipContent>
                    )}
                    <TooltipTrigger asChild>
                        <PopoverTrigger
                            aria-label={t("chatInput.profile.selectModel")}
                            className="chat-input-control-outline inline-flex h-[18.5px] w-full min-w-[18.5px] cursor-pointer items-center gap-1 overflow-hidden rounded-sm border-0 bg-transparent px-1 py-0 text-left text-xs font-medium leading-[18px] text-foreground shadow-none hover:bg-toolbar-hover focus-visible:bg-toolbar-hover @max-[310px]/composer:justify-center @max-[310px]/composer:px-0"
                            onClick={(event) => {
                                if (displayState.kind !== "create") return
                                event.preventDefault()
                                handleCreateProfile()
                            }}
                            type="button">
                            <BoxIcon aria-hidden="true" className="hidden size-[15px] shrink-0 @max-[310px]/composer:block" />
                            <span className="min-w-0 truncate @max-[310px]/composer:sr-only" data-chat-input-profile-text>
                                {profileSwitchFlow.statusText
                                    ? t("chatInput.profile.status", {
                                          profile: displayLine,
                                          status: profileSwitchFlow.statusText,
                                      })
                                    : displayLine}
                            </span>
                            {displayState.kind !== "create" && (
                                <ChevronDownIcon
                                    aria-hidden="true"
                                    className="size-3 shrink-0 transition-transform duration-150 ease-out motion-reduce:transition-none @max-[310px]/composer:hidden"
                                    style={{ transform: open ? "rotate(180deg)" : "rotate(0deg)" }}
                                />
                            )}
                        </PopoverTrigger>
                    </TooltipTrigger>
                </Tooltip>
                <ComposerMenu aria-label={t("chatInput.profile.available")} className="w-[320px]" data-testid="profile-menu">
                    <div className="flex max-h-[min(360px,70vh,var(--radix-popover-content-available-height))] flex-col">
                        {/* Title row with separation toggle */}
                        <div className="flex shrink-0 items-center justify-between border-b border-editor-group-border px-3 py-2">
                            <span className="text-xs font-medium" style={{ color: "var(--vscode-foreground)" }}>
                                {t("chatInput.profile.available")}
                            </span>
                            <div className="flex items-center gap-1.5">
                                <span className="text-[10px]" style={{ color: "var(--vscode-descriptionForeground)" }}>
                                    {t("chatInput.profile.split")}
                                </span>
                                <Switch
                                    checked={planActSeparateModelsSetting}
                                    className="scale-75"
                                    onClick={toggleSeparation}
                                    title={t(
                                        planActSeparateModelsSetting
                                            ? "chatInput.profile.disableSplit"
                                            : "chatInput.profile.enableSplit",
                                    )}
                                />
                                <button
                                    aria-label={t("chatInput.profile.settings")}
                                    className="cursor-pointer bg-transparent border-0 p-0"
                                    onClick={() => {
                                        setOpen(false)
                                        onOpenSettings()
                                    }}
                                    style={{ color: "var(--vscode-foreground)", opacity: 0.6 }}
                                    title={t("chatInput.profile.settings")}
                                    type="button">
                                    <SettingsIcon size={14} />
                                </button>
                            </div>
                        </div>

                        {/* Act/Plan tabs (only in separated mode) */}
                        {planActSeparateModelsSetting && (
                            <div className="flex shrink-0 border-b border-editor-group-border">
                                {(["act", "plan"] as ModeTab[]).map((tab) => (
                                    <button
                                        className="flex-1 cursor-pointer bg-transparent border-0 py-1.5 text-xs font-medium"
                                        key={tab}
                                        onClick={() => setActiveTab(tab)}
                                        style={{
                                            color:
                                                activeTab === tab
                                                    ? "var(--vscode-foreground)"
                                                    : "var(--vscode-descriptionForeground)",
                                            borderBottom:
                                                activeTab === tab
                                                    ? "2px solid var(--vscode-button-background)"
                                                    : "2px solid transparent",
                                        }}
                                        type="button">
                                        {t(tab === "act" ? "chatInput.mode.act" : "chatInput.mode.plan")}
                                    </button>
                                ))}
                            </div>
                        )}

                        {/* Profile list */}
                        <div className="min-h-0 overflow-y-auto overscroll-contain" data-testid="profile-list">
                            {visibleProfiles.length === 0 ? (
                                profiles.length === 0 ? (
                                    <button
                                        className="w-full cursor-pointer border-0 bg-transparent px-3 py-2 text-left text-xs text-foreground hover:bg-list-hover"
                                        onClick={handleCreateProfile}
                                        type="button">
                                        {t("chatInput.profile.create")}
                                    </button>
                                ) : (
                                    <div className="px-3 py-2 text-xs" style={{ color: "var(--vscode-descriptionForeground)" }}>
                                        {t("chatInput.profile.emptyMode")}
                                    </div>
                                )
                            ) : (
                                visibleProfiles.map((profile) => (
                                    <ProfileMenuRow
                                        key={profile.id}
                                        onSelect={handleSelect}
                                        profile={profile}
                                        selected={isSelected(profile)}
                                    />
                                ))
                            )}
                        </div>
                    </div>
                </ComposerMenu>
            </Popover>
        </div>
    )
}

export default ModelSwitcher

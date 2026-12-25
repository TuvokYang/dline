import {
    MAX_PARALLEL_SUBAGENTS,
    MAX_PARALLEL_TOOL_CALLS,
    MIN_PARALLEL_EXECUTIONS,
    resolveMaxParallelSubagents,
    resolveMaxParallelToolCalls,
} from "@shared/concurrency-limits"
import { EmptyRequest, StringRequest } from "@shared/proto/dline/common"
import type { UpdateSettingsRequest } from "@shared/proto/dline/state"
import { memo, type ReactNode, useCallback, useEffect, useState } from "react"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useExtensionState } from "@/context/ExtensionStateContext"
import type { UiTranslator } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { SpeechServiceClient, UiServiceClient } from "@/services/grpc-client"
import AggressiveRenderingSetting from "../AggressiveRenderingSetting"
import AwayModeSettings from "../AwayModeSettings"
import Section from "../Section"
import SettingsSlider from "../SettingsSlider"
import { updateSetting } from "../utils/settingsHandlers"
import { SpeechInputSettings, type SpeechProfileOption } from "./SpeechInputSettings"
import WebToolsSettings from "./WebToolsSettings"

// Reusable checkbox component for feature settings
interface FeatureCheckboxProps {
    checked: boolean | undefined
    onChange: (checked: boolean) => void
    label: string
    description: ReactNode
    disabled?: boolean
    isRemoteLocked?: boolean
    remoteTooltip?: string
    isVisible?: boolean
}

type FeatureSettingKey = Exclude<keyof UpdateSettingsRequest, "metadata">
type McpDisplayModeValue = "rich" | "plain" | "markdown"

function isMcpDisplayModeValue(value: string): value is McpDisplayModeValue {
    return value === "rich" || value === "plain" || value === "markdown"
}

// Interface for feature toggle configuration
interface FeatureToggle {
    id: string
    label: string
    description: ReactNode
    settingKey: FeatureSettingKey
    stateKey: string
}

const agentFeatures = (t: UiTranslator): FeatureToggle[] => [
    {
        id: "subagents",
        label: t("settings.ui.features.subagents"),
        description: t("settings.ui.features.subagentsHelp"),
        stateKey: "subagentsEnabled",
        settingKey: "subagentsEnabled",
    },
    {
        id: "enable-mcp",
        label: t("settings.ui.features.mcp"),
        description: t("settings.ui.features.mcpHelp"),
        stateKey: "mcpEnabled",
        settingKey: "mcpEnabled",
    },
    {
        id: "mcp-tools-on-demand",
        label: t("settings.ui.features.mcpOnDemand"),
        description: t("settings.ui.features.mcpOnDemandHelp"),
        stateKey: "mcpToolsOnDemandEnabled",
        settingKey: "mcpToolsOnDemandEnabled",
    },
    {
        id: "active-tasks-env-details",
        label: t("settings.ui.features.active"),
        description: t("settings.ui.features.activeHelp"),
        stateKey: "showActiveTasksInEnvDetails",
        settingKey: "showActiveTasksInEnvDetails",
    },
    {
        id: "strict-plan-mode",
        label: t("settings.ui.features.strictPlan"),
        description: t("settings.ui.features.strictPlanHelp"),
        stateKey: "strictPlanModeEnabled",
        settingKey: "strictPlanModeEnabled",
    },
    {
        id: "image-generation",
        label: t("settings.ui.features.images"),
        description: t("settings.ui.features.imagesHelp"),
        stateKey: "imageGenerationEnabled",
        settingKey: "imageGenerationEnabled",
    },
    {
        id: "web-tools",
        label: t("settings.ui.features.web"),
        description: t("settings.ui.features.webHelp"),
        stateKey: "clineWebToolsEnabled",
        settingKey: "clineWebToolsEnabled",
    },
    {
        id: "yolo",
        label: t("settings.ui.features.yolo"),
        description: t("settings.ui.features.yoloHelp"),
        stateKey: "yoloModeToggled",
        settingKey: "yoloModeToggled",
    },
    {
        id: "lazy-teammate",
        label: t("settings.ui.features.lazy"),
        description: t("settings.ui.features.lazyHelp"),
        stateKey: "lazyTeammateModeEnabled",
        settingKey: "lazyTeammateModeEnabled",
    },
]

const editorFeatures = (t: UiTranslator): FeatureToggle[] => [
    {
        id: "show-feature-tips",
        label: t("settings.ui.features.tips"),
        description: t("settings.ui.features.tipsHelp"),
        stateKey: "showFeatureTips",
        settingKey: "showFeatureTips",
    },
    {
        id: "background-edit",
        label: t("settings.ui.features.background"),
        description: t("settings.ui.features.backgroundHelp"),
        stateKey: "backgroundEditEnabled",
        settingKey: "backgroundEditEnabled",
    },
    {
        id: "checkpoints",
        label: t("settings.ui.features.checkpoints"),
        description: t("settings.ui.features.checkpointsHelp"),
        stateKey: "enableCheckpointsSetting",
        settingKey: "enableCheckpointsSetting",
    },
]

const advancedFeatures = (t: UiTranslator): FeatureToggle[] => [
    {
        id: "hooks",
        label: t("settings.ui.features.hooks"),
        description: t("settings.ui.features.hooksHelp"),
        stateKey: "hooksEnabled",
        settingKey: "hooksEnabled",
    },
]

const FeatureRow = memo(
    ({
        checked = false,
        onChange,
        label,
        description,
        disabled,
        isRemoteLocked,
        isVisible = true,
        remoteTooltip,
    }: FeatureCheckboxProps) => {
        if (!isVisible) {
            return null
        }

        const checkbox = (
            <div className="flex items-center justify-between w-full">
                <div>{label}</div>
                <div>
                    <Switch
                        aria-label={label}
                        checked={checked}
                        className="shrink-0"
                        disabled={disabled || isRemoteLocked}
                        id={label}
                        onCheckedChange={onChange}
                        size="lg"
                    />
                    {isRemoteLocked && <i className="codicon codicon-lock text-description text-sm" />}
                </div>
            </div>
        )

        return (
            <div className="flex flex-col items-start justify-between gap-4 py-3 w-full">
                <div className="space-y-0.5 flex-1 w-full">
                    {isRemoteLocked ? (
                        <Tooltip>
                            <TooltipTrigger asChild>{checkbox}</TooltipTrigger>
                            <TooltipContent className="max-w-xs" side="top">
                                {remoteTooltip}
                            </TooltipContent>
                        </Tooltip>
                    ) : (
                        checkbox
                    )}
                </div>
                <div className="text-xs text-description">{description}</div>
            </div>
        )
    },
)

interface FeatureSettingsSectionProps {
    renderSectionHeader: (tabId: string) => JSX.Element | null
}

interface ExperimentalGroup {
    id: string
    heading: string
    visible: boolean
    content: ReactNode
}

export function ExperimentalSettingsSection({ renderSectionHeader }: FeatureSettingsSectionProps) {
    const { t } = useUiTranslation()
    const state = useExtensionState()
    const groups: ExperimentalGroup[] = [
        {
            id: "account",
            heading: t("settings.ui.experimental.groupAccount"),
            visible: state.accountEnabled?.featureFlag === true,
            content: (
                <FeatureRow
                    checked={state.accountEnabled?.user}
                    description={t("settings.ui.features.accountHelp")}
                    label={t("settings.ui.features.account")}
                    onChange={(checked) => updateSetting("accountEnabled", checked)}
                />
            ),
        },
        {
            id: "chat",
            heading: t("settings.ui.experimental.groupChat"),
            visible: state.awayModeGateEnabled === true || state.aggressiveRendering?.featureFlag === true,
            content: (
                <>
                    <AwayModeSettings
                        automatic={state.autoAwayModeEnabled ?? false}
                        enabled={state.awayModeEnabled ?? false}
                        gateEnabled={state.awayModeGateEnabled ?? false}
                        onChange={updateSetting}
                    />
                    <AggressiveRenderingSetting />
                </>
            ),
        },
        {
            id: "workspace",
            heading: t("settings.ui.experimental.groupWorkspace"),
            visible: state.worktreesEnabled?.featureFlag === true,
            content: (
                <FeatureRow
                    checked={state.worktreesEnabled?.user}
                    description={t("settings.ui.features.worktreesHelp")}
                    label={t("settings.ui.features.worktrees")}
                    onChange={(checked) => updateSetting("worktreesEnabled", checked)}
                />
            ),
        },
        {
            id: "checkpoints",
            heading: t("settings.ui.experimental.groupCheckpoints"),
            visible: state.externalFileCheckpoints?.featureFlag === true,
            content: (
                <FeatureRow
                    checked={state.externalFileCheckpoints?.user}
                    description={t("settings.ui.features.externalHelp")}
                    label={t("settings.ui.features.external")}
                    onChange={(checked) => updateSetting("externalFileCheckpointsEnabled", checked)}
                />
            ),
        },
    ]
    const visibleGroups = groups.filter((group) => group.visible)

    return (
        <div className="mb-2">
            {renderSectionHeader("experimental")}
            <Section>
                <div className="flex flex-col gap-5" id="experimental-features">
                    {visibleGroups.length === 0 ? (
                        <p className="m-0 text-xs text-description">{t("settings.ui.experimental.empty")}</p>
                    ) : (
                        visibleGroups.map((group) => (
                            <div id={`experimental-${group.id}`} key={group.id}>
                                <div className="text-xs font-medium text-foreground/80 uppercase tracking-wider mb-3">
                                    {group.heading}
                                </div>
                                <div className="relative rounded-md border border-editor-widget-border/50 p-3 pt-0">
                                    {group.content}
                                </div>
                            </div>
                        ))
                    )}
                </div>
            </Section>
        </div>
    )
}

const FeatureSettingsSection = ({ renderSectionHeader }: FeatureSettingsSectionProps) => {
    const { t } = useUiTranslation()
    const {
        enableCheckpointsSetting,
        hooksEnabled,
        mcpDisplayMode,
        strictPlanModeEnabled,
        subagentsEnabled,
        mcpEnabled,
        mcpToolsOnDemandEnabled,
        imageGenerationEnabled,
        clineWebToolsEnabled,
        localWebSearchEngine,
        searxngSearchUrl,
        maxParallelToolCalls,
        maxParallelSubagents,
        backgroundEditEnabled,
        showFeatureTips,
        showActiveTasksInEnvDetails,
        speechInputEnabled,
        speechProfileId,
        profileCatalogRevision,
        yoloModeToggled,
        lazyTeammateModeEnabled,
        remoteConfigSettings,
    } = useExtensionState()
    const managedYolo = remoteConfigSettings?.yoloModeToggled

    const [speechProfiles, setSpeechProfiles] = useState<SpeechProfileOption[]>([])

    // biome-ignore lint/correctness/useExhaustiveDependencies: profileCatalogRevision re-runs the profile list fetch when the Profile catalog changes.
    useEffect(() => {
        let active = true
        SpeechServiceClient.listSpeechProfiles(EmptyRequest.create())
            .then((response) => {
                if (!active) return
                setSpeechProfiles(
                    response.profiles.map((profile) => ({
                        profileId: profile.id,
                        name: profile.name,
                        provider: profile.provider,
                    })),
                )
            })
            .catch(() => {
                if (active) setSpeechProfiles([])
            })
        return () => {
            active = false
        }
    }, [profileCatalogRevision])

    const handleOpenApiConfiguration = useCallback(() => {
        void UiServiceClient.scrollToSettings(StringRequest.create({ value: "api-config" })).catch(() => undefined)
    }, [])

    const handleMaxParallelToolCallsChange = useCallback((value: number) => {
        updateSetting("maxParallelToolCalls", value)
    }, [])

    const handleMaxParallelSubagentsChange = useCallback((value: number) => {
        updateSetting("maxParallelSubagents", value)
    }, [])

    const handleMcpDisplayModeChange = useCallback((value: string) => {
        if (isMcpDisplayModeValue(value)) {
            updateSetting("mcpDisplayMode", value)
        }
    }, [])

    // State lookup for mapped features
    const featureState: Record<string, boolean | undefined> = {
        showFeatureTips,
        showActiveTasksInEnvDetails,
        enableCheckpointsSetting,
        strictPlanModeEnabled,
        hooksEnabled,
        subagentsEnabled,
        mcpEnabled,
        mcpToolsOnDemandEnabled,
        imageGenerationEnabled,
        clineWebToolsEnabled,
        backgroundEditEnabled,
        yoloModeToggled: managedYolo ?? yoloModeToggled,
        lazyTeammateModeEnabled,
    }

    // Visibility lookup for features with feature flags
    const featureVisibility: Record<string, boolean | undefined> = {
        // How MCP tools reach the model only matters while MCP itself is on.
        mcpToolsOnDemandEnabled: mcpEnabled !== false,
    }

    const handleFeatureChange = useCallback((feature: FeatureToggle, checked: boolean) => {
        updateSetting(feature.settingKey, checked)
    }, [])

    return (
        <div className="mb-2">
            {renderSectionHeader("features")}
            <Section>
                <div className="mb-5 flex flex-col gap-3">
                    {/* Core features */}
                    <div>
                        <div className="text-xs font-medium text-foreground/80 uppercase tracking-wider mb-3">
                            {t("settings.ui.features.agent")}
                        </div>
                        <div
                            className="relative p-3 pt-0 my-3 rounded-md border border-editor-widget-border/50"
                            id="agent-features">
                            {agentFeatures(t).map((feature) => (
                                <div key={feature.id}>
                                    <FeatureRow
                                        checked={featureState[feature.stateKey]}
                                        description={feature.description}
                                        isRemoteLocked={feature.id === "yolo" && managedYolo !== undefined}
                                        isVisible={featureVisibility[feature.stateKey] ?? true}
                                        key={feature.id}
                                        label={feature.label}
                                        onChange={(checked) => handleFeatureChange(feature, checked)}
                                        remoteTooltip={t("settings.ui.managed")}
                                    />
                                    {feature.id === "subagents" && featureState[feature.stateKey] && (
                                        <SettingsSlider
                                            label={t("settings.ui.features.parallelSubagents", { max: MAX_PARALLEL_SUBAGENTS })}
                                            max={MAX_PARALLEL_SUBAGENTS}
                                            min={MIN_PARALLEL_EXECUTIONS}
                                            onChange={handleMaxParallelSubagentsChange}
                                            step={1}
                                            value={resolveMaxParallelSubagents(maxParallelSubagents)}
                                            valueWidth="w-6"
                                        />
                                    )}
                                    {feature.id === "web-tools" && (
                                        <WebToolsSettings
                                            localWebSearchEngine={localWebSearchEngine}
                                            searxngSearchUrl={searxngSearchUrl}
                                        />
                                    )}
                                </div>
                            ))}
                            <SettingsSlider
                                label={t("settings.ui.features.parallelTools", { max: MAX_PARALLEL_TOOL_CALLS })}
                                max={MAX_PARALLEL_TOOL_CALLS}
                                min={MIN_PARALLEL_EXECUTIONS}
                                onChange={handleMaxParallelToolCallsChange}
                                step={1}
                                value={resolveMaxParallelToolCalls(maxParallelToolCalls)}
                                valueWidth="w-6"
                            />
                            <SpeechInputSettings
                                enabled={speechInputEnabled === true}
                                onEnabledChange={(enabled) => updateSetting("speechInputEnabled", enabled)}
                                onOpenApiConfiguration={handleOpenApiConfiguration}
                                onProfileChange={(profileId) => updateSetting("speechProfileId", profileId ?? "")}
                                profileId={speechProfileId}
                                profiles={speechProfiles}
                            />
                        </div>
                    </div>

                    {/* Editor features */}
                    <div>
                        <div className="text-xs font-medium text-foreground/80 uppercase tracking-wider mb-3">
                            {t("settings.ui.features.editor")}
                        </div>
                        <div
                            className="relative p-3 pt-0 my-3 rounded-md border border-editor-widget-border/50"
                            id="optional-features">
                            {editorFeatures(t).map((feature) => (
                                <FeatureRow
                                    checked={featureState[feature.stateKey]}
                                    description={feature.description}
                                    isVisible={featureVisibility[feature.stateKey] ?? true}
                                    key={feature.id}
                                    label={feature.label}
                                    onChange={(checked) => handleFeatureChange(feature, checked)}
                                />
                            ))}
                        </div>
                    </div>
                </div>

                {/* Advanced */}
                <div>
                    <div className="text-xs font-medium text-foreground/80 uppercase tracking-wider mb-3">
                        {t("settings.ui.features.advanced")}
                    </div>
                    <div className="relative p-3 my-3 rounded-md border border-editor-widget-border/50" id="advanced-features">
                        <div className="space-y-3">
                            {advancedFeatures(t).map((feature) => (
                                <FeatureRow
                                    checked={featureState[feature.stateKey]}
                                    description={feature.description}
                                    isVisible={featureVisibility[feature.stateKey] ?? true}
                                    key={feature.id}
                                    label={feature.label}
                                    onChange={(checked) => handleFeatureChange(feature, checked)}
                                />
                            ))}

                            {/* MCP Display Mode */}
                            <div className="space-y-2">
                                <Label className="text-sm font-medium text-foreground">
                                    {t("settings.ui.features.mcpDisplay")}
                                </Label>
                                <Select onValueChange={handleMcpDisplayModeChange} value={mcpDisplayMode}>
                                    <SelectTrigger className="w-full">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="plain">{t("settings.ui.features.plain")}</SelectItem>
                                        <SelectItem value="rich">{t("settings.ui.features.rich")}</SelectItem>
                                        <SelectItem value="markdown">Markdown</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>
                    </div>
                </div>
            </Section>
        </div>
    )
}
export default memo(FeatureSettingsSection)

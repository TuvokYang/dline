import {
    RuleScope,
    ToggleAgentsRuleRequest,
    ToggleClineRuleRequest,
    ToggleCursorRuleRequest,
    ToggleSkillRequest,
    ToggleSubagentRequest,
    ToggleWindsurfRuleRequest,
    ToggleWorkflowRequest,
} from "@shared/proto/dline/file"
import { VSCodeLink } from "@vscode/webview-ui-toolkit/react"
import React, { useEffect, useRef, useState } from "react"
import styled from "styled-components"
import { useShellEnvironment } from "@/components/chat/ShellEnvironmentModal"
import PopupModalContainer, { type EditorAnchor } from "@/components/common/PopupModalContainer"
import { useApiProfiles } from "@/components/settings/providers/useApiProfiles"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useTaskCapabilityToggles } from "@/hooks/useTaskCapabilityToggles"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { FileServiceClient } from "@/services/grpc-client"
import { isMacOSOrLinux } from "@/utils/platformUtils"
import { CapabilityRichText } from "./CapabilityRichText"
import { CapabilityScopeNotice, type CapabilityStorageScope } from "./CapabilityScopeNotice"
import HookRow from "./HookRow"
import { KeyedMutationQueue } from "./keyed-mutation-queue"
import NewRuleRow from "./NewRuleRow"
import RuleRow from "./RuleRow"
import RulesToggleList from "./RulesToggleList"
import SubagentRow from "./SubagentRow"

function projectDiscoveredToggles(
    discovered: Record<string, boolean>,
    taskSnapshot: Record<string, boolean> | undefined,
): Record<string, boolean> {
    return Object.fromEntries(
        Object.keys(discovered).map((resourceId) => [resourceId, taskSnapshot?.[resourceId] ?? discovered[resourceId]]),
    )
}

const ClineRulesToggleModal = ({ editorRef }: { editorRef: EditorAnchor }) => {
    const { t } = useUiTranslation()
    const {
        globalClineRulesToggles: globalClineRulesTogglesState = {},
        localClineRulesToggles: localClineRulesTogglesState = {},
        localCursorRulesToggles: localCursorRulesTogglesState = {},
        localWindsurfRulesToggles: localWindsurfRulesTogglesState = {},
        localAgentsRulesToggles: localAgentsRulesTogglesState = {},
        localWorkflowToggles: localWorkflowTogglesState = {},
        globalWorkflowToggles: globalWorkflowTogglesState = {},
        remoteRulesToggles: remoteRulesTogglesState = {},
        remoteWorkflowToggles: remoteWorkflowTogglesState = {},
        remoteConfigSettings = {},
        hooksEnabled,
        capabilityFiles,
    } = useExtensionState()
    const capabilityScope = useTaskCapabilityToggles()
    const { profiles, loaded, error, reloadProfiles } = useApiProfiles()
    const directory = {
        tools: capabilityFiles?.tools,
        candidates: capabilityFiles?.candidates,
        profiles: profiles.filter((profile) => profile.enabled && profile.usedFor.includes("subagents")),
        loaded,
        error: error?.message,
        reloadProfiles,
    }
    // Where a resource comes from and where its preference is stored are two
    // separate axes: a global rule can be turned off for one task only. The
    // section headings name the origin, so the notice names the storage layer.
    const storageScope: CapabilityStorageScope = capabilityScope.isTaskScoped ? "task" : "workspace"
    const globalClineRulesToggles = projectDiscoveredToggles(
        globalClineRulesTogglesState,
        capabilityScope.snapshot?.globalClineRulesToggles,
    )
    const localClineRulesToggles = projectDiscoveredToggles(
        localClineRulesTogglesState,
        capabilityScope.snapshot?.localClineRulesToggles,
    )
    const localCursorRulesToggles = projectDiscoveredToggles(
        localCursorRulesTogglesState,
        capabilityScope.snapshot?.localCursorRulesToggles,
    )
    const localWindsurfRulesToggles = projectDiscoveredToggles(
        localWindsurfRulesTogglesState,
        capabilityScope.snapshot?.localWindsurfRulesToggles,
    )
    const localAgentsRulesToggles = projectDiscoveredToggles(
        localAgentsRulesTogglesState,
        capabilityScope.snapshot?.localAgentsRulesToggles,
    )
    const localWorkflowToggles = projectDiscoveredToggles(
        localWorkflowTogglesState,
        capabilityScope.snapshot?.localWorkflowToggles,
    )
    const globalWorkflowToggles = projectDiscoveredToggles(
        globalWorkflowTogglesState,
        capabilityScope.snapshot?.globalWorkflowToggles,
    )
    const remoteRulesToggles = capabilityScope.snapshot?.remoteRulesToggles ?? remoteRulesTogglesState
    const remoteWorkflowToggles = capabilityScope.snapshot?.remoteWorkflowToggles ?? remoteWorkflowTogglesState
    const { globalSkills = [], localSkills = [], globalSubagents = [], localSubagents = [], hooks } = capabilityFiles ?? {}
    const { globalHooks = [], workspaceHooks = [] } = hooks ?? {}
    const mutationQueueRef = useRef(new KeyedMutationQueue())
    const runCapabilityMutation = (mutationKey: string, operation: () => Promise<void>) =>
        mutationQueueRef.current.enqueue(mutationKey, operation)

    const isWindows = !isMacOSOrLinux()
    const [isVisible, setIsVisible] = useState(false)
    const buttonRef = useRef<HTMLDivElement>(null)
    const [currentView, setCurrentView] = useState<"rules" | "workflows" | "hooks" | "skills" | "subagents" | "environment">(
        "rules",
    )

    const environment = useShellEnvironment(isVisible && currentView === "environment")

    // Auto-switch to rules tab if hooks become disabled while viewing hooks tab
    useEffect(() => {
        if (currentView === "hooks" && !hooksEnabled) {
            setCurrentView("rules")
        }
    }, [currentView, hooksEnabled])

    // Format global rules for display with proper typing
    const globalRules = Object.entries(globalClineRulesToggles || {})
        .map(([path, enabled]): [string, boolean] => [path, enabled as boolean])
        .sort(([a], [b]) => a.localeCompare(b))

    // Format local rules for display with proper typing
    const localRules = Object.entries(localClineRulesToggles || {})
        .map(([path, enabled]): [string, boolean] => [path, enabled as boolean])
        .sort(([a], [b]) => a.localeCompare(b))

    const cursorRules = Object.entries(localCursorRulesToggles || {})
        .map(([path, enabled]): [string, boolean] => [path, enabled as boolean])
        .sort(([a], [b]) => a.localeCompare(b))

    const windsurfRules = Object.entries(localWindsurfRulesToggles || {})
        .map(([path, enabled]): [string, boolean] => [path, enabled as boolean])
        .sort(([a], [b]) => a.localeCompare(b))

    const agentsRules = Object.entries(localAgentsRulesToggles || {})
        .map(([path, enabled]): [string, boolean] => [path, enabled as boolean])
        .sort(([a], [b]) => a.localeCompare(b))

    const localWorkflows = Object.entries(localWorkflowToggles || {})
        .map(([path, enabled]): [string, boolean] => [path, enabled as boolean])
        .sort(([a], [b]) => a.localeCompare(b))

    const globalWorkflows = Object.entries(globalWorkflowToggles || {})
        .map(([path, enabled]): [string, boolean] => [path, enabled as boolean])
        .sort(([a], [b]) => a.localeCompare(b))

    // Get remote rules and workflows from remote config
    const remoteGlobalRules = remoteConfigSettings.remoteGlobalRules || []
    const remoteGlobalWorkflows = remoteConfigSettings.remoteGlobalWorkflows || []

    // Check if we have any remote rules or workflows
    const hasRemoteRules = remoteGlobalRules.length > 0
    const hasRemoteWorkflows = remoteGlobalWorkflows.length > 0

    // Handle toggle rule using gRPC
    const toggleRule = (isGlobal: boolean, rulePath: string, enabled: boolean) =>
        runCapabilityMutation(`${isGlobal ? "global" : "local"}:rule:${rulePath}`, async () => {
            if (capabilityScope.isTaskScoped) {
                await capabilityScope.updateToggle(
                    isGlobal ? "globalClineRulesToggles" : "localClineRulesToggles",
                    rulePath,
                    enabled,
                )
                return
            }
            await FileServiceClient.toggleClineRule(
                ToggleClineRuleRequest.create({ scope: isGlobal ? RuleScope.GLOBAL : RuleScope.LOCAL, rulePath, enabled }),
            )
        })

    const toggleCursorRule = (rulePath: string, enabled: boolean) =>
        runCapabilityMutation(`local:cursor-rule:${rulePath}`, async () => {
            if (capabilityScope.isTaskScoped) {
                await capabilityScope.updateToggle("localCursorRulesToggles", rulePath, enabled)
                return
            }
            await FileServiceClient.toggleCursorRule(ToggleCursorRuleRequest.create({ rulePath, enabled }))
        })

    const toggleWindsurfRule = (rulePath: string, enabled: boolean) =>
        runCapabilityMutation(`local:windsurf-rule:${rulePath}`, async () => {
            if (capabilityScope.isTaskScoped) {
                await capabilityScope.updateToggle("localWindsurfRulesToggles", rulePath, enabled)
                return
            }
            await FileServiceClient.toggleWindsurfRule(ToggleWindsurfRuleRequest.create({ rulePath, enabled }))
        })

    const toggleAgentsRule = (rulePath: string, enabled: boolean) =>
        runCapabilityMutation(`local:agents-rule:${rulePath}`, async () => {
            if (capabilityScope.isTaskScoped) {
                await capabilityScope.updateToggle("localAgentsRulesToggles", rulePath, enabled)
                return
            }
            await FileServiceClient.toggleAgentsRule(ToggleAgentsRuleRequest.create({ rulePath, enabled }))
        })

    // Toggle hook handler
    const toggleHook = (isGlobal: boolean, hookName: string, enabled: boolean, workspaceName?: string) => {
        FileServiceClient.toggleHook({
            metadata: {},
            hookName,
            isGlobal,
            enabled,
            workspaceName,
        }).catch((error) => console.error("Error toggling hook:", error))
    }

    const toggleWorkflow = (isGlobal: boolean, workflowPath: string, enabled: boolean) =>
        runCapabilityMutation(`${isGlobal ? "global" : "local"}:workflow:${workflowPath}`, async () => {
            if (capabilityScope.isTaskScoped) {
                await capabilityScope.updateToggle(
                    isGlobal ? "globalWorkflowToggles" : "localWorkflowToggles",
                    workflowPath,
                    enabled,
                )
                return
            }
            await FileServiceClient.toggleWorkflow(
                ToggleWorkflowRequest.create({
                    workflowPath,
                    enabled,
                    scope: isGlobal ? RuleScope.GLOBAL : RuleScope.LOCAL,
                }),
            )
        })

    // Handle toggle for remote rules
    const toggleRemoteRule = (ruleName: string, enabled: boolean) =>
        runCapabilityMutation(`remote:rule:${ruleName}`, async () => {
            if (capabilityScope.isTaskScoped) {
                await capabilityScope.updateToggle("remoteRulesToggles", ruleName, enabled)
                return
            }
            await FileServiceClient.toggleClineRule(
                ToggleClineRuleRequest.create({ scope: RuleScope.REMOTE, rulePath: ruleName, enabled }),
            )
        })

    // Handle toggle for remote workflows
    const toggleRemoteWorkflow = (workflowName: string, enabled: boolean) =>
        runCapabilityMutation(`remote:workflow:${workflowName}`, async () => {
            if (capabilityScope.isTaskScoped) {
                await capabilityScope.updateToggle("remoteWorkflowToggles", workflowName, enabled)
                return
            }
            await FileServiceClient.toggleWorkflow(
                ToggleWorkflowRequest.create({ workflowPath: workflowName, enabled, scope: RuleScope.REMOTE }),
            )
        })

    // Handle toggle for skills
    const toggleSkill = (isGlobal: boolean, skillPath: string, enabled: boolean) =>
        runCapabilityMutation(
            `${skillPath.startsWith("remote:") ? "remote" : isGlobal ? "global" : "local"}:skill:${skillPath}`,
            async () => {
                if (capabilityScope.isTaskScoped) {
                    const isRemote = skillPath.startsWith("remote:")
                    await capabilityScope.updateToggle(
                        isRemote ? "remoteSkillsToggles" : isGlobal ? "globalSkillsToggles" : "localSkillsToggles",
                        isRemote ? skillPath.slice("remote:".length) : skillPath,
                        enabled,
                    )
                    return
                }
                await FileServiceClient.toggleSkill(ToggleSkillRequest.create({ skillPath, isGlobal, enabled }))
            },
        )

    const toggleSubagent = (isGlobal: boolean, subagentPath: string, enabled: boolean) =>
        runCapabilityMutation(`${isGlobal ? "global" : "local"}:subagent:${subagentPath}`, async () => {
            if (capabilityScope.isTaskScoped) {
                await capabilityScope.updateToggle(
                    isGlobal ? "globalSubagentsToggles" : "localSubagentsToggles",
                    subagentPath,
                    enabled,
                )
                return
            }
            await FileServiceClient.toggleSubagent(ToggleSubagentRequest.create({ subagentPath, isGlobal, enabled }))
        })

    return (
        <div className="inline-flex min-w-0 max-w-full shrink-0 items-center">
            <div className="inline-flex w-full items-center" ref={buttonRef}>
                <Tooltip>
                    {!isVisible && <TooltipContent>{t("capabilities.manage")}</TooltipContent>}
                    <TooltipTrigger asChild>
                        <button
                            aria-expanded={isVisible}
                            aria-haspopup="dialog"
                            aria-label={t(isVisible ? "capabilities.hide" : "capabilities.show")}
                            className="chat-input-control-outline inline-flex size-[18.5px] shrink-0 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent p-0 text-foreground shadow-none transition-colors duration-150 hover:bg-toolbar-hover focus-visible:bg-toolbar-hover"
                            onClick={() => setIsVisible(!isVisible)}
                            type="button">
                            <i className="codicon codicon-law" style={{ fontSize: "12.5px" }} />
                        </button>
                    </TooltipTrigger>
                </Tooltip>
            </div>

            {isVisible && (
                <PopupModalContainer
                    aria-label={t("capabilities.manage")}
                    data-testid="capabilities-popup"
                    editorRef={editorRef}
                    height="min(520px, calc(100vh - 110px))"
                    onDismiss={() => setIsVisible(false)}
                    triggerRef={buttonRef}>
                    {/* Fixed header section - tabs and description */}
                    <div className="flex-shrink-0 px-3 pt-2">
                        {/* Tabs container */}
                        <div
                            style={{
                                display: "flex",
                                justifyContent: "space-between",
                                marginBottom: "10px",
                                overflow: "hidden",
                            }}>
                            <div
                                style={{
                                    display: "flex",
                                    gap: "1px",
                                    borderBottom: "1px solid var(--vscode-panel-border)",
                                    flexWrap: "wrap",
                                }}>
                                <TabButton isActive={currentView === "rules"} onClick={() => setCurrentView("rules")}>
                                    {t("capabilities.rules")}
                                </TabButton>
                                <TabButton isActive={currentView === "workflows"} onClick={() => setCurrentView("workflows")}>
                                    {t("capabilities.workflows")}
                                </TabButton>
                                {hooksEnabled && (
                                    <TabButton isActive={currentView === "hooks"} onClick={() => setCurrentView("hooks")}>
                                        {t("capabilities.hooks")}
                                    </TabButton>
                                )}
                                <TabButton isActive={currentView === "skills"} onClick={() => setCurrentView("skills")}>
                                    {t("capabilities.skills")}
                                </TabButton>
                                <TabButton isActive={currentView === "subagents"} onClick={() => setCurrentView("subagents")}>
                                    {t("capabilities.subagents")}
                                </TabButton>
                                <TabButton isActive={currentView === "environment"} onClick={() => setCurrentView("environment")}>
                                    {t("capabilities.environments")}
                                </TabButton>
                            </div>
                        </div>

                        {/* Remote config banner */}
                        {(currentView === "rules" && hasRemoteRules) || (currentView === "workflows" && hasRemoteWorkflows) ? (
                            <div className="flex items-center gap-2 px-3 py-3 mb-4 bg-vscode-textBlockQuote-background border-l-[3px] border-vscode-textLink-foreground">
                                <i className="codicon codicon-lock text-sm" />
                                <span className="text-base">
                                    {t(currentView === "rules" ? "capabilities.managedRules" : "capabilities.managedWorkflows")}
                                </span>
                            </div>
                        ) : null}

                        {/* Description text */}
                        {currentView !== "environment" && (
                            <div className="text-xs text-description mb-4">
                                {currentView === "rules" ? (
                                    <p>
                                        {t("capabilities.rulesDescription")}{" "}
                                        <VSCodeLink
                                            className="text-xs"
                                            href="https://docs.dline.cc/customization/rules/"
                                            style={{ display: "inline", fontSize: "inherit" }}>
                                            {t("capabilities.docs")}
                                        </VSCodeLink>
                                    </p>
                                ) : currentView === "workflows" ? (
                                    <p>
                                        <CapabilityRichText
                                            parts={[
                                                {
                                                    name: "workflow",
                                                    node: <span className="text-foreground font-bold">/workflow-name</span>,
                                                },
                                            ]}
                                            render={(slot) =>
                                                t("capabilities.workflowsDescription", { workflow: slot("workflow") })
                                            }
                                        />{" "}
                                        <VSCodeLink
                                            className="text-xs inline"
                                            href="https://docs.dline.cc/customization/workflows/">
                                            {t("capabilities.docs")}
                                        </VSCodeLink>
                                    </p>
                                ) : currentView === "skills" ? (
                                    <p>
                                        <CapabilityRichText
                                            parts={[{ name: "tool", node: <span className="font-bold">use_skill</span> }]}
                                            render={(slot) => t("capabilities.skillsDescription", { tool: slot("tool") })}
                                        />
                                    </p>
                                ) : currentView === "subagents" ? (
                                    <p>{t("capabilities.subagentsDescription")}</p>
                                ) : (
                                    <p>{t("capabilities.hooksDescription")}</p>
                                )}
                            </div>
                        )}
                    </div>

                    {/* Scrollable content area */}
                    <div
                        className={
                            currentView === "environment"
                                ? "flex min-h-0 flex-1 overflow-hidden"
                                : "flex-1 overflow-y-auto px-3 pb-3"
                        }
                        style={{ minHeight: 0 }}>
                        {environment}
                        {currentView !== "environment" && <CapabilityScopeNotice scope={storageScope} />}
                        {currentView !== "environment" &&
                            (currentView === "rules" ? (
                                <>
                                    {/* Remote Rules Section */}
                                    {hasRemoteRules && (
                                        <div className="mb-3">
                                            <div className="text-sm font-normal mb-2">{t("capabilities.enterpriseRules")}</div>
                                            <div className="flex flex-col gap-0">
                                                {remoteGlobalRules.map((rule) => {
                                                    const enabled =
                                                        rule.alwaysEnabled ||
                                                        (remoteRulesToggles[rule.name] ??
                                                            remoteRulesTogglesState[rule.name] ??
                                                            true)
                                                    return (
                                                        <RuleRow
                                                            alwaysEnabled={rule.alwaysEnabled}
                                                            enabled={enabled}
                                                            isGlobal={false}
                                                            isRemote={true}
                                                            key={rule.name}
                                                            rulePath={rule.name}
                                                            ruleType="cline"
                                                            toggleRule={toggleRemoteRule}
                                                        />
                                                    )
                                                })}
                                            </div>
                                        </div>
                                    )}

                                    {/* Global Rules Section */}
                                    <div className="mb-3">
                                        <div className="text-sm font-normal mb-2">{t("capabilities.globalRules")}</div>

                                        {/* File-based Global Rules */}
                                        <RulesToggleList
                                            isGlobal={true}
                                            listGap="small"
                                            rules={globalRules}
                                            ruleType={"cline"}
                                            showNewRule={true}
                                            showNoRules={false}
                                            toggleRule={(rulePath, enabled) => toggleRule(true, rulePath, enabled)}
                                        />
                                    </div>

                                    {/* Local Rules Section */}
                                    <div className="-mb-2.5">
                                        <div className="text-sm font-normal mb-2">{t("capabilities.workspaceRules")}</div>
                                        <RulesToggleList
                                            isGlobal={false}
                                            listGap="small"
                                            rules={localRules}
                                            ruleType={"cline"}
                                            showNewRule={false}
                                            showNoRules={false}
                                            toggleRule={(rulePath, enabled) => toggleRule(false, rulePath, enabled)}
                                        />

                                        <RulesToggleList
                                            isGlobal={false}
                                            listGap="small"
                                            rules={cursorRules}
                                            ruleType={"cursor"}
                                            showNewRule={false}
                                            showNoRules={false}
                                            toggleRule={toggleCursorRule}
                                        />
                                        <RulesToggleList
                                            isGlobal={false}
                                            listGap="small"
                                            rules={windsurfRules}
                                            ruleType={"windsurf"}
                                            showNewRule={false}
                                            showNoRules={false}
                                            toggleRule={toggleWindsurfRule}
                                        />
                                        <RulesToggleList
                                            isGlobal={false}
                                            listGap="small"
                                            rules={agentsRules}
                                            ruleType={"agents"}
                                            showNewRule={true}
                                            showNoRules={false}
                                            toggleRule={toggleAgentsRule}
                                        />
                                    </div>
                                </>
                            ) : currentView === "workflows" ? (
                                <>
                                    {/* Remote Workflows Section */}
                                    {hasRemoteWorkflows && (
                                        <div className="mb-3">
                                            <div className="text-sm font-normal mb-2">
                                                {t("capabilities.enterpriseWorkflows")}
                                            </div>
                                            <div className="flex flex-col gap-0">
                                                {remoteGlobalWorkflows.map((workflow) => {
                                                    const enabled =
                                                        workflow.alwaysEnabled ||
                                                        (remoteWorkflowToggles[workflow.name] ??
                                                            remoteWorkflowTogglesState[workflow.name] ??
                                                            true)
                                                    return (
                                                        <RuleRow
                                                            alwaysEnabled={workflow.alwaysEnabled}
                                                            enabled={enabled}
                                                            isGlobal={false}
                                                            isRemote={true}
                                                            key={workflow.name}
                                                            rulePath={workflow.name}
                                                            ruleType="workflow"
                                                            toggleRule={toggleRemoteWorkflow}
                                                        />
                                                    )
                                                })}
                                            </div>
                                        </div>
                                    )}

                                    {/* Global Workflows Section */}
                                    <div className="mb-3">
                                        <div className="text-sm font-normal mb-2">{t("capabilities.globalWorkflows")}</div>

                                        {/* File-based Global Workflows */}
                                        <RulesToggleList
                                            isGlobal={true}
                                            listGap="small"
                                            rules={globalWorkflows}
                                            ruleType={"workflow"}
                                            showNewRule={true}
                                            showNoRules={false}
                                            toggleRule={(rulePath, enabled) => toggleWorkflow(true, rulePath, enabled)}
                                        />
                                    </div>

                                    {/* Local Workflows Section */}
                                    <div className="-mb-2.5">
                                        <div className="text-sm font-normal mb-2">{t("capabilities.workspaceWorkflows")}</div>
                                        <RulesToggleList
                                            isGlobal={false}
                                            listGap="small"
                                            rules={localWorkflows}
                                            ruleType={"workflow"}
                                            showNewRule={true}
                                            showNoRules={false}
                                            toggleRule={(rulePath, enabled) => toggleWorkflow(false, rulePath, enabled)}
                                        />
                                    </div>
                                </>
                            ) : currentView === "hooks" ? (
                                <>
                                    <div className="text-xs text-description mb-4">
                                        <p>
                                            {t(isWindows ? "capabilities.hooksWindows" : "capabilities.hooksUnix")}{" "}
                                            <VSCodeLink
                                                className="text-xs"
                                                href="https://docs.dline.cc/customization/hooks/"
                                                style={{ display: "inline", fontSize: "inherit" }}>
                                                {t("capabilities.docs")}
                                            </VSCodeLink>
                                        </p>
                                    </div>
                                    {/* Hooks Tab */}
                                    {/* Windows warning banner */}
                                    {isWindows && (
                                        <div className="flex items-center gap-2 px-3 py-3 mb-4 bg-vscode-inputValidation-warningBackground border-l-[3px] border-vscode-inputValidation-warningBorder">
                                            <i className="codicon codicon-warning text-sm" />
                                            <span className="text-base">{t("capabilities.hooksWindowsWarning")}</span>
                                        </div>
                                    )}

                                    {/* Global Hooks */}
                                    <div className="mb-3">
                                        <div className="text-sm font-normal mb-2">{t("capabilities.globalHooks")}</div>
                                        <div className="flex flex-col gap-0">
                                            {[...globalHooks]
                                                .sort((a, b) => a.name.localeCompare(b.name))
                                                .map((hook) => (
                                                    <HookRow
                                                        absolutePath={hook.absolutePath}
                                                        enabled={hook.enabled}
                                                        hookName={hook.name}
                                                        isGlobal={true}
                                                        isWindows={isWindows}
                                                        key={hook.name}
                                                        onToggle={(name: string, newEnabled: boolean) =>
                                                            toggleHook(true, name, newEnabled)
                                                        }
                                                    />
                                                ))}
                                            <NewRuleRow
                                                existingHooks={globalHooks.map((h) => h.name)}
                                                isGlobal={true}
                                                ruleType="hook"
                                            />
                                        </div>
                                    </div>

                                    {/* Workspace Hooks - one section per workspace */}
                                    {workspaceHooks.map((workspace, index) => (
                                        <div
                                            className={index === workspaceHooks.length - 1 ? "-mb-2.5" : "mb-3"}
                                            key={workspace.workspaceName}>
                                            <div className="text-sm font-normal mb-2">
                                                {workspace.workspaceName}/.agents/hooks/
                                            </div>
                                            <div className="flex flex-col gap-0">
                                                {[...workspace.hooks]
                                                    .sort((a, b) => a.name.localeCompare(b.name))
                                                    .map((hook) => (
                                                        <HookRow
                                                            absolutePath={hook.absolutePath}
                                                            enabled={hook.enabled}
                                                            hookName={hook.name}
                                                            isGlobal={false}
                                                            isWindows={isWindows}
                                                            key={hook.absolutePath}
                                                            onToggle={(name: string, newEnabled: boolean) =>
                                                                toggleHook(false, name, newEnabled, workspace.workspaceName)
                                                            }
                                                            workspaceName={workspace.workspaceName}
                                                        />
                                                    ))}
                                                <NewRuleRow
                                                    existingHooks={workspace.hooks.map((h) => h.name)}
                                                    isGlobal={false}
                                                    ruleType="hook"
                                                    workspaceName={workspace.workspaceName}
                                                />
                                            </div>
                                        </div>
                                    ))}
                                </>
                            ) : currentView === "skills" ? (
                                <>
                                    {/* Enterprise Skills Section (remote) */}
                                    {globalSkills.some((s) => s.path.startsWith("remote:")) && (
                                        <div className="mb-3">
                                            <div className="text-sm font-normal mb-2">{t("capabilities.enterpriseSkills")}</div>
                                            <div className="flex flex-col gap-0">
                                                {globalSkills
                                                    .filter((s) => s.path.startsWith("remote:"))
                                                    .sort((a, b) => a.name.localeCompare(b.name))
                                                    .map((skill) => (
                                                        <RuleRow
                                                            alwaysEnabled={skill.alwaysEnabled}
                                                            enabled={
                                                                skill.alwaysEnabled ||
                                                                (capabilityScope.snapshot?.remoteSkillsToggles[skill.name] ??
                                                                    skill.enabled)
                                                            }
                                                            isGlobal={true}
                                                            isRemote={true}
                                                            key={skill.path}
                                                            rulePath={skill.name}
                                                            ruleType="skill"
                                                            toggleRule={(_path, enabled) =>
                                                                toggleSkill(true, skill.path, enabled)
                                                            }
                                                        />
                                                    ))}
                                            </div>
                                        </div>
                                    )}

                                    {/* Global Skills Section */}
                                    <div className="mb-3">
                                        <div className="text-sm font-normal mb-2">{t("capabilities.globalSkills")}</div>
                                        <div className="flex flex-col gap-0">
                                            {globalSkills
                                                .filter((s) => !s.path.startsWith("remote:"))
                                                .sort((a, b) => a.name.localeCompare(b.name))
                                                .map((skill) => (
                                                    <RuleRow
                                                        enabled={
                                                            capabilityScope.snapshot?.globalSkillsToggles[skill.path] ??
                                                            skill.enabled
                                                        }
                                                        isGlobal={true}
                                                        key={skill.path}
                                                        rulePath={skill.path}
                                                        ruleType="skill"
                                                        toggleRule={(_path, enabled) => toggleSkill(true, skill.path, enabled)}
                                                    />
                                                ))}
                                            <NewRuleRow isGlobal={true} ruleType="skill" />
                                        </div>
                                    </div>

                                    {/* Workspace Skills Section */}
                                    <div className="-mb-2.5">
                                        <div className="text-sm font-normal mb-2">{t("capabilities.workspaceSkills")}</div>
                                        <div className="flex flex-col gap-0">
                                            {[...localSkills]
                                                .sort((a, b) => a.name.localeCompare(b.name))
                                                .map((skill) => (
                                                    <RuleRow
                                                        enabled={
                                                            capabilityScope.snapshot?.localSkillsToggles[skill.path] ??
                                                            skill.enabled
                                                        }
                                                        isGlobal={false}
                                                        key={skill.path}
                                                        rulePath={skill.path}
                                                        ruleType="skill"
                                                        toggleRule={(path, enabled) => toggleSkill(false, path, enabled)}
                                                    />
                                                ))}
                                            <NewRuleRow isGlobal={false} ruleType="skill" />
                                        </div>
                                    </div>
                                </>
                            ) : currentView === "subagents" ? (
                                <>
                                    {/* Global Subagents Section */}
                                    <div className="mb-3">
                                        <div className="text-sm font-normal mb-2">{t("capabilities.globalSubagents")}</div>
                                        <div className="flex flex-col gap-0">
                                            {[...globalSubagents]
                                                .sort((a, b) => a.name.localeCompare(b.name))
                                                .map((agent) => (
                                                    <SubagentRow
                                                        agent={{
                                                            ...agent,
                                                            enabled:
                                                                capabilityScope.snapshot?.globalSubagentsToggles[agent.path] ??
                                                                agent.enabled,
                                                        }}
                                                        directory={directory}
                                                        isGlobal={true}
                                                        key={agent.path}
                                                        onToggle={(_path, enabled) => toggleSubagent(true, agent.path, enabled)}
                                                    />
                                                ))}
                                            <NewRuleRow isGlobal={true} ruleType="subagent" />
                                        </div>
                                    </div>

                                    {/* Workspace Subagents Section */}
                                    <div className="-mb-2.5">
                                        <div className="text-sm font-normal mb-2">{t("capabilities.workspaceSubagents")}</div>
                                        <div className="flex flex-col gap-0">
                                            {[...localSubagents]
                                                .sort((a, b) => a.name.localeCompare(b.name))
                                                .map((agent) => (
                                                    <SubagentRow
                                                        agent={{
                                                            ...agent,
                                                            enabled:
                                                                capabilityScope.snapshot?.localSubagentsToggles[agent.path] ??
                                                                agent.enabled,
                                                        }}
                                                        directory={directory}
                                                        isGlobal={false}
                                                        key={agent.path}
                                                        onToggle={(_path, enabled) => toggleSubagent(false, agent.path, enabled)}
                                                    />
                                                ))}
                                            <NewRuleRow isGlobal={false} ruleType="subagent" />
                                        </div>
                                    </div>
                                </>
                            ) : null)}
                    </div>
                </PopupModalContainer>
            )}
        </div>
    )
}

const StyledTabButton = styled.button`
	background: none;
	border: none;
	border-bottom: 2px solid transparent;
	color: var(--vscode-descriptionForeground);
	padding: 8px 12px;
	cursor: pointer;
	font-size: 13px;
	margin-bottom: -1px;
	font-family: inherit;
	white-space: nowrap;

	&[aria-pressed="true"] {
		border-bottom-color: var(--vscode-foreground);
	}

	&[aria-pressed="true"], &:hover {
		color: var(--vscode-foreground);
	}
`

export const TabButton = ({
    children,
    isActive,
    onClick,
}: {
    children: React.ReactNode
    isActive: boolean
    onClick: () => void
}) => (
    <StyledTabButton aria-pressed={isActive} onClick={onClick}>
        {children}
    </StyledTabButton>
)

export default ClineRulesToggleModal

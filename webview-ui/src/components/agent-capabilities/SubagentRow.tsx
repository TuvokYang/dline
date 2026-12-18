import { EmptyRequest, StringRequest } from "@shared/proto/dline/common"
import {
    DeleteSubagentRequest,
    SubagentCapabilitiesResponse,
    SubagentCapabilityInfo,
    SubagentInfo,
    ToolGroup,
} from "@shared/proto/dline/file"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { DlineDefaultTool as Tool } from "@shared/tools"
import { ChevronDownIcon, ChevronRightIcon, LockKeyhole, PenIcon, Search, Trash2Icon } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { nativeSelectOptionStyle, nativeSelectStyle } from "@/components/ui/native-select-theme"
import { Switch } from "@/components/ui/switch"
import type { UiTranslator } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { FileServiceClient } from "@/services/grpc-client"
import { CapabilityRichText } from "./CapabilityRichText"
import { SubagentCapabilityGroup, SubagentCapabilityList, SubagentSourceHeading } from "./SubagentCapabilityList"
import capabilityStyles from "./SubagentCapabilityList.module.css"
import { type McpChoiceGroup, SubagentMcpList } from "./SubagentMcpList"
import useSubagentConfig, { type SubagentConfig } from "./useSubagentConfig"

interface SubagentRowProps {
    agent: SubagentInfo
    directory?: {
        tools?: ToolGroup[]
        candidates?: SubagentCapabilitiesResponse
        profiles: Pick<ApiProfile, "name" | "id">[]
        loaded: boolean
        error?: string | null
        reloadProfiles: () => Promise<unknown>
    }
    isGlobal: boolean
    onToggle: (path: string, enabled: boolean) => Promise<void> | void
    onDelete?: () => void
}

type ResourceTab = "rules" | "skills" | "workflows" | "mcp"
type Tab = "tools" | ResourceTab
interface Choice {
    key: string
    name: string
    description: string
    source: string
    sourceLabel?: string
    scope?: string
    path?: string
    server?: string
    kind?: "tools" | "resources"
    value: string
    required: boolean
    available: boolean
    unavailableReason?: string
    selected: boolean
    requires: string[]
}

interface McpChoice extends Choice {
    server: string
    kind: "tools" | "resources"
}

const TABS: Tab[] = ["tools", "rules", "skills", "workflows", "mcp"]
const LABELS = {
    tools: "capabilities.tools",
    rules: "capabilities.rules",
    skills: "capabilities.skills",
    workflows: "capabilities.workflows",
    mcp: "capabilities.mcp",
} as const
const DIRECTORY_LABELS = {
    tools: "capabilities.subagent.toolDirectory",
    capabilities: "capabilities.subagent.capabilityDirectory",
    profiles: "capabilities.subagent.profileDirectory",
} as const
const ACTION_ERRORS = {
    toggle: "capabilities.subagent.toggleError",
    delete: "capabilities.subagent.deleteError",
    open: "capabilities.subagent.openError",
} as const
const PREREQUISITES: Record<Tab, string[]> = {
    tools: [],
    rules: [],
    skills: [Tool.LOAD_SKILL],
    workflows: [Tool.LOAD_WORKFLOW],
    mcp: [Tool.LOAD_MCP, Tool.MCP_USE, Tool.MCP_ACCESS],
}
const ruleKey = (rule: { scope: string; path: string }) => JSON.stringify([rule.scope, rule.path])
const mcpKey = (server: string, kind: string, value: string) => JSON.stringify([server, kind, value])
const mcpSource = (name: string, displayName?: string) =>
    displayName && displayName !== name ? `${displayName} (${name})` : name
const toolGroupLabel = (name: string, t: UiTranslator) => {
    switch (name) {
        case "Read-only":
            return t("capabilities.subagent.source.readOnly")
        case "Write":
            return t("capabilities.subagent.source.write")
        default:
            return name
    }
}
const sourceName = (scope: string, t: UiTranslator) => {
    switch (scope) {
        case "global":
            return t("capabilities.subagent.source.global")
        case "workspace":
            return t("capabilities.subagent.source.workspace")
        case "remote":
            return t("capabilities.subagent.source.remote")
        default:
            return scope || t("capabilities.subagent.source.unknown")
    }
}
const changeMembership = (values: string[], value: string, checked: boolean) =>
    checked ? [...new Set([...values, value])] : values.filter((item) => item !== value)

/** Merge the read-only directory with selections, including disappeared entries. */
function resourceChoices(
    tab: Exclude<ResourceTab, "mcp">,
    catalog: SubagentCapabilityInfo[],
    config: SubagentConfig,
    t: UiTranslator,
): Choice[] {
    const choices = new Map<string, Choice>()
    for (const item of catalog) {
        const key = tab === "rules" ? ruleKey(item) : item.name
        choices.set(key, {
            ...item,
            key,
            value: item.name,
            source: item.scope,
            sourceLabel: sourceName(item.scope, t),
            selected: tab === "rules" ? config.rules.some((rule) => ruleKey(rule) === key) : config[tab].includes(item.name),
            requires: PREREQUISITES[tab],
        })
    }
    const selected =
        tab === "rules"
            ? config.rules.map((rule) => ({ ...rule, name: rule.path, key: ruleKey(rule) }))
            : config[tab].map((name) => ({ name, scope: "", path: "", key: name }))
    for (const item of selected) {
        if (choices.has(item.key)) continue
        choices.set(item.key, {
            ...item,
            value: item.name,
            description: t("capabilities.subagent.missingDescription"),
            source: item.scope || "unavailable",
            sourceLabel: item.scope ? sourceName(item.scope, t) : t("capabilities.subagent.source.unavailable"),
            required: false,
            available: false,
            unavailableReason: t("capabilities.subagent.missingReason"),
            selected: true,
            requires: PREREQUISITES[tab],
        })
    }
    return [...choices.values()]
}

function mcpChoices(catalog: SubagentCapabilitiesResponse["mcp"], config: SubagentConfig, t: UiTranslator): McpChoice[] {
    const choices = new Map<string, McpChoice>()
    for (const server of catalog) {
        const selected = config.mcp.filter((item) => item.server === server.name)
        const source = mcpSource(server.name, server.displayName)
        for (const kind of ["tools", "resources"] as const) {
            const items =
                kind === "tools"
                    ? server.tools.map((tool) => ({ ...tool, value: tool.name }))
                    : server.resources.map((resource) => ({ ...resource, value: resource.uri }))
            for (const item of items) {
                const key = mcpKey(server.name, kind, item.value)
                choices.set(key, {
                    key,
                    name: item.name || item.value,
                    value: item.value,
                    description: item.description,
                    source,
                    server: server.name,
                    kind,
                    required: false,
                    available: server.available,
                    unavailableReason: server.unavailableReason,
                    selected: selected.some((selection) => selection[kind].includes(item.value)),
                    requires: kind === "tools" ? [Tool.LOAD_MCP, Tool.MCP_USE] : [Tool.MCP_ACCESS],
                })
            }
        }
    }
    for (const selection of config.mcp) {
        for (const kind of ["tools", "resources"] as const) {
            for (const value of selection[kind]) {
                const key = mcpKey(selection.server, kind, value)
                if (choices.has(key)) continue
                const server = catalog.find((item) => item.name === selection.server)
                choices.set(key, {
                    key,
                    name: value,
                    value,
                    description: t("capabilities.subagent.missingMcpDescription"),
                    source: mcpSource(selection.server, server?.displayName),
                    server: selection.server,
                    kind,
                    required: false,
                    available: false,
                    unavailableReason: server?.unavailableReason || t("capabilities.subagent.missingMcpReason"),
                    selected: true,
                    requires: kind === "tools" ? [Tool.LOAD_MCP, Tool.MCP_USE] : [Tool.MCP_ACCESS],
                })
            }
        }
    }
    return [...choices.values()]
}

function choiceLabel(tab: Tab, item: Choice, t: UiTranslator) {
    if (tab === "rules") return t("capabilities.subagent.useRule", { scope: item.scope || "", path: item.path || "" })
    if (tab === "skills") return t("capabilities.subagent.useSkill", { name: item.name })
    if (tab === "workflows") return t("capabilities.subagent.useWorkflow", { name: item.name })
    if (tab === "mcp")
        return t(item.kind === "resources" ? "capabilities.subagent.useMcpResource" : "capabilities.subagent.useMcpTool", {
            server: item.server || "",
            value: item.value,
        })
    return t("capabilities.subagent.useTool", { name: item.name })
}

function SelectionRow({
    tab,
    item,
    missing,
    disabled,
    onChange,
}: {
    tab: Tab
    item: Choice
    missing: string[]
    disabled: boolean
    onChange: (checked: boolean) => void
}) {
    const { t } = useUiTranslation()
    const id = useId()
    const locked = disabled || item.required || !item.available || missing.length > 0
    const invalid = (item.required || item.selected) && (!item.available || missing.length > 0)
    return (
        <div className={`rounded px-2 py-2 ${tab === "mcp" ? "hover:bg-foreground/5" : capabilityStyles.item}`}>
            <label className={`flex gap-2.5 ${invalid ? "text-error" : locked ? "cursor-default" : "cursor-pointer"}`}>
                <input
                    aria-describedby={`${id}-description`}
                    aria-invalid={invalid || undefined}
                    aria-label={choiceLabel(tab, item, t)}
                    checked={item.required || item.selected}
                    className="mt-0.5 size-3.5 shrink-0"
                    disabled={locked}
                    onChange={(event) => onChange(event.target.checked)}
                    type="checkbox"
                />
                <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="break-all text-xs font-medium">{item.name}</span>
                        {invalid && (
                            <span className="text-[10px] font-medium text-error">{t("capabilities.subagent.inactive")}</span>
                        )}
                        {item.kind && (
                            <span className="text-[10px] text-description">
                                {t(item.kind === "tools" ? "capabilities.subagent.tool" : "capabilities.subagent.resource")}
                            </span>
                        )}
                        <span className="ml-auto text-[10px] text-foreground/95">{item.sourceLabel ?? item.source}</span>
                    </span>
                    <span className="mt-1 block text-xs text-foreground/95" id={`${id}-description`}>
                        {item.description}
                        {tab === "rules" && item.path && item.path !== item.name && (
                            <span className="block break-all">{item.path}</span>
                        )}
                        {item.kind === "resources" && item.value !== item.name && (
                            <span className="block break-all">{item.value}</span>
                        )}
                        {item.required && <span className="block">{t("capabilities.subagent.requiredSelection")}</span>}
                        {!item.available && (
                            <span className={`block ${invalid ? "text-error" : "text-warning"}`}>
                                {t("capabilities.subagent.unavailable", {
                                    reason: item.unavailableReason || t("capabilities.subagent.notAvailable"),
                                })}
                            </span>
                        )}
                        {missing.length > 0 && (
                            <span className={`block ${invalid ? "text-error" : "text-warning"}`}>
                                {t("capabilities.subagent.requires", { tools: missing.join(" + ") })}
                            </span>
                        )}
                    </span>
                </span>
            </label>
            {!item.required && item.selected && !item.available && (
                <Button
                    aria-label={t("capabilities.subagent.removeUnavailableLabel", { selection: choiceLabel(tab, item, t) })}
                    className="ml-5 mt-1"
                    disabled={disabled}
                    onClick={() => onChange(false)}
                    size="xs"
                    variant="ghost">
                    {t("capabilities.subagent.removeUnavailable")}
                </Button>
            )}
        </div>
    )
}

/** Production editor: independent directories, bounded reads, field-only patches. */
const SubagentRowContent: React.FC<SubagentRowProps> = ({ agent, isGlobal, onToggle, onDelete, directory }) => {
    const { t } = useUiTranslation()
    const id = useId()
    const [expanded, setExpanded] = useState(false)
    const [tab, setTab] = useState<Tab>("tools")
    const [query, setQuery] = useState("")
    const [reload, setReload] = useState(0)
    const [fallbackTools, setToolGroups] = useState<ToolGroup[]>([])
    const [fallbackChoices, setCapabilities] = useState<SubagentCapabilitiesResponse>({
        rules: [],
        skills: [],
        workflows: [],
        mcp: [],
    })
    const [fallbackProfiles, setProfiles] = useState<ApiProfile[]>([])
    const [pending, setLoading] = useState({ tools: true, capabilities: true, profiles: true })
    const [failures, setErrors] = useState<Partial<Record<"tools" | "capabilities" | "profiles", string>>>({})
    const toolGroups = directory?.tools ?? fallbackTools
    const capabilities = directory?.candidates ?? fallbackChoices
    const profiles = directory?.profiles ?? fallbackProfiles
    const loading = {
        tools: !directory?.tools && pending.tools,
        capabilities: !directory?.candidates && pending.capabilities,
        profiles: directory ? !directory.loaded && !directory.error : pending.profiles,
    }
    const errors = { ...failures, profiles: directory ? directory.error : failures.profiles }
    const { config, edit, saving, saved, error, refreshError, refresh } = useSubagentConfig(agent)
    const [pendingEnabled, setPendingEnabled] = useState<boolean>()
    const [actionError, setActionError] = useState<{ kind: keyof typeof ACTION_ERRORS; diagnostics: string }>()
    const toggleIntentRef = useRef(0)
    const mountedRef = useRef(true)
    const displayedEnabled = pendingEnabled ?? agent.enabled

    useEffect(() => {
        mountedRef.current = true
        return () => {
            mountedRef.current = false
        }
    }, [])

    useEffect(() => {
        if (pendingEnabled === agent.enabled) setPendingEnabled(undefined)
    }, [agent.enabled, pendingEnabled])

    // Standalone editors without a prepared directory can still request the individual sections.
    const needsTools = !directory?.tools
    const needsChoices = !directory?.candidates
    const needsProfiles = !directory
    useEffect(() => {
        if (!needsTools) return
        let cancelled = false
        FileServiceClient.getAvailableTools({} as EmptyRequest)
            .then((response) => {
                if (!cancelled) setToolGroups(response.groups || [])
            })
            .catch((cause) => {
                if (!cancelled)
                    setErrors((current) => ({
                        ...current,
                        tools: cause instanceof Error ? cause.message : String(cause),
                    }))
            })
            .finally(() => {
                if (!cancelled) setLoading((current) => ({ ...current, tools: false }))
            })
        return () => {
            cancelled = true
        }
    }, [needsTools, reload])

    useEffect(() => {
        if (!expanded || (!needsChoices && !needsProfiles)) return
        let cancelled = false
        // The tool directory is loaded on mount and stays valid across expansion,
        // so only the directories this effect owns are reset to loading.
        setLoading((current) => ({ ...current, capabilities: true, profiles: true }))
        setErrors((current) => {
            const { capabilities: _c, profiles: _p, ...rest } = current
            return rest
        })
        const failed = (kind: "tools" | "capabilities" | "profiles", cause: unknown) => {
            if (!cancelled)
                setErrors((current) => ({ ...current, [kind]: cause instanceof Error ? cause.message : String(cause) }))
        }
        const done = (kind: "tools" | "capabilities" | "profiles") => {
            if (!cancelled) setLoading((current) => ({ ...current, [kind]: false }))
        }
        if (needsChoices) {
            FileServiceClient.getSubagentCapabilities({ subagentPath: agent.path })
                .then((response) => {
                    if (!cancelled) setCapabilities(response)
                })
                .catch((cause) => failed("capabilities", cause))
                .finally(() => done("capabilities"))
        }
        if (needsProfiles) {
            FileServiceClient.getApiProfiles({} as EmptyRequest)
                .then(({ profiles }) => {
                    if (!cancelled)
                        setProfiles(profiles.filter((profile) => profile.enabled && profile.usedFor.includes("subagents")))
                })
                .catch((cause) => failed("profiles", cause))
                .finally(() => done("profiles"))
        }
        return () => {
            cancelled = true
        }
    }, [expanded, agent.path, reload, needsChoices, needsProfiles])

    const allTools = toolGroups.flatMap((group) => group.tools)
    const requiredTools = new Set(allTools.filter((tool) => tool.required).map((tool) => tool.name))
    const effectiveTools = new Set(
        allTools.filter((tool) => tool.required || config.tools.includes(tool.name)).map((tool) => tool.name),
    )
    const tools: Choice[] = toolGroups.flatMap((group) =>
        group.tools.map((tool) => ({
            key: tool.name,
            name: tool.name,
            value: tool.name,
            description: t("capabilities.subagent.toolPurpose", tool),
            source: group.name,
            sourceLabel: toolGroupLabel(group.name, t),
            required: tool.required,
            available: true,
            selected: config.tools.includes(tool.name),
            requires: [],
        })),
    )
    for (const name of config.tools) {
        if (tools.some((tool) => tool.value === name)) continue
        tools.push({
            key: name,
            name,
            value: name,
            source: "unavailable",
            sourceLabel: t("capabilities.subagent.source.unavailable"),
            description: t("capabilities.subagent.missingToolDescription"),
            required: false,
            available: false,
            selected: true,
            requires: [],
        })
    }
    const mcp = mcpChoices(capabilities.mcp, config, t)
    const inventory: Record<Tab, Choice[]> = {
        tools,
        rules: resourceChoices("rules", capabilities.rules, config, t),
        skills: resourceChoices("skills", capabilities.skills, config, t),
        workflows: resourceChoices("workflows", capabilities.workflows, config, t),
        mcp,
    }
    const missingTools = (item: Choice) => item.requires.filter((tool) => !effectiveTools.has(tool))
    const counts = (kind: Tab) => ({
        total: inventory[kind].length,
        active: inventory[kind].filter(
            (item) => (item.required || item.selected) && item.available && missingTools(item).length === 0,
        ).length,
        required: inventory[kind].filter((item) => item.required).length,
    })
    const setTool = (name: string, checked: boolean) => {
        if (requiredTools.has(name)) return
        edit("tools", (current) => changeMembership(current, name, checked).filter((tool) => !requiredTools.has(tool)))
    }
    const setMcpChoices = (server: string, items: readonly Pick<McpChoice, "kind" | "value">[], checked: boolean) => {
        edit("mcp", (current) => {
            const existing = current.filter((entry) => entry.server === server)
            const members = {
                tools: new Set(existing.flatMap((entry) => entry.tools)),
                resources: new Set(existing.flatMap((entry) => entry.resources)),
            }
            for (const { kind, value } of items) {
                if (checked) members[kind].add(value)
                else members[kind].delete(value)
            }
            const next = current.filter((entry) => entry.server !== server)
            if (members.tools.size || members.resources.size) {
                next.push({ server, tools: [...members.tools], resources: [...members.resources] })
            }
            return next
        })
    }
    const setChoice = (item: Choice, checked: boolean) => {
        if (item.required) return
        if (tab === "tools") return setTool(item.value, checked)
        if (tab === "rules") {
            const required = new Set(inventory.rules.filter((rule) => rule.required).map((rule) => rule.key))
            edit("rules", (current) => {
                const next = current.filter((rule) => ruleKey(rule) !== item.key && !required.has(ruleKey(rule)))
                return checked ? [...next, { scope: item.scope || "", path: item.path || "" }] : next
            })
        } else if (tab === "skills" || tab === "workflows") {
            const required = new Set(
                inventory[tab].filter((capability) => capability.required).map((capability) => capability.value),
            )
            edit(tab, (current) => changeMembership(current, item.value, checked).filter((name) => !required.has(name)))
        } else if (item.server && item.kind) {
            setMcpChoices(item.server, [{ kind: item.kind, value: item.value }], checked)
        }
    }
    const handleToggle = async () => {
        const nextEnabled = !displayedEnabled
        const intent = ++toggleIntentRef.current
        setPendingEnabled(nextEnabled)
        setActionError(undefined)
        try {
            await onToggle(agent.path, nextEnabled)
        } catch (cause) {
            if (mountedRef.current && toggleIntentRef.current === intent) {
                setPendingEnabled(undefined)
                setActionError({ kind: "toggle", diagnostics: cause instanceof Error ? cause.message : String(cause) })
            }
        }
    }
    const handleDelete = () => {
        setActionError(undefined)
        FileServiceClient.deleteSubagentFile(DeleteSubagentRequest.create({ subagentPath: agent.path, isGlobal }))
            .then(() => {
                if (mountedRef.current) onDelete?.()
            })
            .catch((cause) => {
                if (mountedRef.current)
                    setActionError({ kind: "delete", diagnostics: cause instanceof Error ? cause.message : String(cause) })
            })
    }
    const handleEdit = () => {
        FileServiceClient.openFile(StringRequest.create({ value: agent.path })).catch((cause) => {
            if (mountedRef.current)
                setActionError({ kind: "open", diagnostics: cause instanceof Error ? cause.message : String(cause) })
        })
    }
    const changeTab = (next: Tab) => {
        setTab(next)
        setQuery("")
    }
    const matches = (item: Choice) =>
        [item.name, item.value, item.description, item.source, item.sourceLabel, item.path, item.server]
            .join(" ")
            .toLowerCase()
            .includes(query.trim().toLowerCase())
    const visible = inventory[tab].filter(matches)
    const required = visible.filter((item) => item.required)
    const sources = new Map<string, Choice[]>()
    if (tab !== "mcp") {
        for (const item of visible) {
            if (item.required) continue
            const items = sources.get(item.source)
            if (items) items.push(item)
            else sources.set(item.source, [item])
        }
    }
    const prerequisites = PREREQUISITES[tab].filter((tool) => !effectiveTools.has(tool))
    const catalogLoading = tab === "tools" ? loading.tools : loading.capabilities
    const catalogError = tab === "tools" ? errors.tools : errors.capabilities
    // Rules do not depend on either loaders or the tool directory being readable.
    const readOnly = catalogLoading || !!catalogError || (tab !== "rules" && (loading.tools || !!errors.tools))
    const renderChoice = (item: Choice) => (
        <SelectionRow
            disabled={readOnly}
            item={item}
            key={item.key}
            missing={missingTools(item)}
            onChange={(checked) => setChoice(item, checked)}
            tab={tab}
        />
    )
    const mcpGroups: McpChoiceGroup[] = []
    if (tab === "mcp") {
        const servers = new Map<string, McpChoice[]>()
        for (const item of mcp) {
            const items = servers.get(item.server)
            if (items) items.push(item)
            else servers.set(item.server, [item])
        }
        for (const [server, items] of servers) {
            if (!items.some(matches)) continue
            const eligible = items.filter((item) => item.available && missingTools(item).length === 0)
            const scope = eligible.length ? eligible : items
            const checked = scope.filter((item) => item.selected).length
            mcpGroups.push({
                server,
                label: items[0].source,
                available: items.some((item) => item.available),
                count: items.filter((item) => item.selected).length,
                total: items.length,
                state: checked === 0 ? "none" : checked === scope.length ? "all" : "partial",
                disabled: readOnly || eligible.length === 0,
                select: (next) => setMcpChoices(server, eligible, next),
                details: items.map(renderChoice),
            })
        }
    }

    return (
        <div className="mb-2.5">
            <div className="capability-field flex items-center rounded px-2 py-2">
                <button
                    aria-controls={`${id}-configuration`}
                    aria-expanded={expanded}
                    aria-label={t("capabilities.subagent.configure", { name: agent.name })}
                    className="mr-1 rounded p-0.5 hover:bg-toolbar-hover"
                    onClick={() => setExpanded(!expanded)}
                    type="button">
                    {expanded ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
                </button>
                <span className="mr-1 flex min-w-0 flex-1 flex-wrap items-center" title={agent.path}>
                    <span className="ph-no-capture font-medium">{agent.name}</span>
                    <span className="ml-2 text-[10px] text-description">
                        {t(isGlobal ? "capabilities.subagent.global" : "capabilities.subagent.workspace")}
                    </span>
                    {agent.description && (
                        <span className="ml-2 max-w-[200px] truncate text-xs text-description">{agent.description}</span>
                    )}
                    <span className="ml-2 text-xs text-description">
                        {loading.tools
                            ? t("capabilities.subagent.loading", { name: t(LABELS.tools) })
                            : errors.tools
                              ? t("capabilities.subagent.directoryUnavailable")
                              : t("capabilities.subagent.toolSummary", {
                                    active: counts("tools").active,
                                    total: counts("tools").total,
                                })}
                    </span>
                </span>
                <div className="flex items-center gap-2">
                    <Switch
                        aria-label={t("capabilities.subagent.enable", { name: agent.name })}
                        checked={displayedEnabled}
                        className="mx-1"
                        onClick={handleToggle}
                    />
                    <Button
                        aria-label={t("capabilities.subagent.edit")}
                        onClick={handleEdit}
                        size="xs"
                        title={t("capabilities.subagent.edit")}
                        variant="icon">
                        <PenIcon />
                    </Button>
                    <Button
                        aria-label={t("capabilities.subagent.delete")}
                        disabled={saving}
                        onClick={handleDelete}
                        size="xs"
                        title={t("capabilities.subagent.delete")}
                        variant="icon">
                        <Trash2Icon />
                    </Button>
                </div>
            </div>
            {actionError && (
                <div className="mt-1 text-xs text-error" role="alert">
                    {t(ACTION_ERRORS[actionError.kind])}
                    <details>
                        <summary>{t("capabilities.diagnostics")}</summary>
                        {actionError.diagnostics}
                    </details>
                </div>
            )}
            {expanded && (
                <section
                    aria-label={t("capabilities.subagent.configuration", { name: agent.name })}
                    className="ml-6 mt-1 rounded border border-editor-group-border bg-foreground/3 p-3"
                    id={`${id}-configuration`}>
                    <label className="mb-3 flex flex-col gap-1 text-xs" htmlFor={`${id}-profile`}>
                        <span className="font-medium">{t("capabilities.subagent.profile")}</span>
                        <select
                            className="capability-field w-full rounded border p-1.5 text-xs"
                            disabled={loading.profiles || !!errors.profiles}
                            id={`${id}-profile`}
                            onChange={(event) => {
                                const profile = event.target.value
                                edit("profile", () => profile)
                            }}
                            style={nativeSelectStyle}
                            value={config.profile}>
                            <option style={nativeSelectOptionStyle} value="">
                                {t("capabilities.subagent.defaultProfile")}
                            </option>
                            {config.profile && !profiles.some((profile) => profile.name === config.profile) && (
                                <option style={nativeSelectOptionStyle} value={config.profile}>
                                    {t("capabilities.subagent.unavailableProfile", { name: config.profile })}
                                </option>
                            )}
                            {profiles.map((profile) => (
                                <option key={profile.id || profile.name} style={nativeSelectOptionStyle} value={profile.name}>
                                    {profile.name}
                                </option>
                            ))}
                        </select>
                    </label>
                    {Object.values(errors).some(Boolean) && (
                        <div className="mb-2 rounded border border-editor-group-border p-2 text-xs" role="alert">
                            {(["tools", "capabilities", "profiles"] as const).map(
                                (kind) =>
                                    errors[kind] && (
                                        <p className="my-1" key={kind}>
                                            {t("capabilities.subagent.loadError", {
                                                kind: t(DIRECTORY_LABELS[kind]),
                                                reason: errors[kind] || "",
                                            })}
                                        </p>
                                    ),
                            )}
                            <Button
                                onClick={() => {
                                    if (directory?.error) void directory.reloadProfiles()
                                    setReload((current) => current + 1)
                                }}
                                size="xs"
                                variant="secondary">
                                {t("capabilities.subagent.retryDirectories")}
                            </Button>
                        </div>
                    )}
                    <div
                        aria-label={t("capabilities.subagent.categories")}
                        className="flex border-b border-editor-group-border"
                        role="tablist">
                        {TABS.map((kind, index) => {
                            const count = counts(kind)
                            return (
                                <button
                                    aria-controls={`${id}-panel-${kind}`}
                                    aria-label={t("capabilities.subagent.categoryCount", { name: t(LABELS[kind]), ...count })}
                                    aria-selected={tab === kind}
                                    className={`flex min-w-0 flex-1 flex-wrap items-center justify-center gap-1 border-0 border-b-2 bg-transparent px-1 py-2 text-xs ${tab === kind ? "border-link font-medium text-foreground" : "border-transparent text-foreground/85"}`}
                                    id={`${id}-tab-${kind}`}
                                    key={kind}
                                    onClick={() => changeTab(kind)}
                                    onKeyDown={(event) => {
                                        const next =
                                            event.key === "ArrowRight"
                                                ? (index + 1) % TABS.length
                                                : event.key === "ArrowLeft"
                                                  ? (index + TABS.length - 1) % TABS.length
                                                  : event.key === "Home"
                                                    ? 0
                                                    : event.key === "End"
                                                      ? TABS.length - 1
                                                      : undefined
                                        if (next === undefined) return
                                        event.preventDefault()
                                        changeTab(TABS[next])
                                        document.getElementById(`${id}-tab-${TABS[next]}`)?.focus()
                                    }}
                                    role="tab"
                                    tabIndex={tab === kind ? 0 : -1}
                                    type="button">
                                    {t(LABELS[kind])}
                                    <span className="rounded bg-foreground/5 px-1 text-[10px]">
                                        {count.active}/{count.total}
                                    </span>
                                    {count.required > 0 && (
                                        <span className="text-[10px]">
                                            {t("capabilities.subagent.requiredCount", { count: count.required })}
                                        </span>
                                    )}
                                </button>
                            )
                        })}
                    </div>
                    <div aria-labelledby={`${id}-tab-${tab}`} id={`${id}-panel-${tab}`} role="tabpanel" tabIndex={0}>
                        <div className="capability-field my-3 flex items-center gap-2 rounded border border-editor-group-border px-2">
                            <Search className="shrink-0 text-description" size={13} />
                            <input
                                aria-label={t("capabilities.subagent.search", { name: t(LABELS[tab]) })}
                                className="min-w-0 flex-1 border-0 bg-transparent py-1.5 text-xs text-foreground outline-none"
                                onChange={(event) => setQuery(event.target.value)}
                                placeholder={t("capabilities.subagent.searchPlaceholder", { name: t(LABELS[tab]) })}
                                type="search"
                                value={query}
                            />
                        </div>
                        {tab !== "tools" && (
                            <p className="mb-2 text-xs text-description">
                                {tab === "rules"
                                    ? t("capabilities.subagent.ruleHelp")
                                    : tab === "mcp"
                                      ? t("capabilities.subagent.mcpHelp")
                                      : t("capabilities.subagent.loadHelp", { name: t(LABELS[tab]) })}
                            </p>
                        )}
                        {prerequisites.length > 0 && !loading.tools && !errors.tools && (
                            <div className="mb-2 rounded border border-editor-group-border bg-foreground/3 p-2.5" role="note">
                                <div className="flex items-center gap-1.5 text-xs font-medium">
                                    <LockKeyhole size={13} /> {t("capabilities.subagent.missingPrerequisites")}
                                </div>
                                <p className="my-1 text-[11px] text-description">{t("capabilities.subagent.prerequisiteHelp")}</p>
                                <div className="flex flex-wrap gap-1.5">
                                    {prerequisites.map((tool) =>
                                        allTools.some((item) => item.name === tool) ? (
                                            <Button key={tool} onClick={() => setTool(tool, true)} size="xs" variant="secondary">
                                                {t("capabilities.subagent.enableTool", { name: tool })}
                                            </Button>
                                        ) : (
                                            <span className="text-xs text-warning" key={tool}>
                                                {t("capabilities.subagent.unavailableTool", { name: tool })}
                                            </span>
                                        ),
                                    )}
                                </div>
                            </div>
                        )}
                        <div
                            aria-busy={catalogLoading}
                            aria-label={t("capabilities.subagent.directory", { name: t(LABELS[tab]) })}
                            className="max-h-[280px] min-h-[120px] overflow-y-auto pr-1"
                            role="group">
                            {catalogLoading ? (
                                <p className="text-xs text-description" role="status">
                                    {t("capabilities.subagent.loading", { name: t(LABELS[tab]) })}
                                </p>
                            ) : catalogError && visible.length === 0 ? (
                                <p className="text-xs text-description">{t("capabilities.subagent.directoryUnavailable")}</p>
                            ) : visible.length === 0 ? (
                                <div className="flex min-h-[120px] flex-col items-center justify-center gap-2 text-center text-description">
                                    <span className="text-xs">
                                        {query.trim()
                                            ? t("capabilities.subagent.noMatching")
                                            : t("capabilities.subagent.noAvailable", { name: t(LABELS[tab]) })}
                                    </span>
                                    <span className="max-w-[300px] text-[11px]">
                                        {query.trim()
                                            ? t("capabilities.subagent.searchHelp")
                                            : t("capabilities.subagent.directoryHelp")}
                                    </span>
                                </div>
                            ) : tab === "mcp" ? (
                                <SubagentMcpList groups={mcpGroups} />
                            ) : (
                                <SubagentCapabilityList>
                                    {required.length > 0 && (
                                        <SubagentCapabilityGroup
                                            heading={
                                                <SubagentSourceHeading>
                                                    {t("capabilities.subagent.requiredHelp")}
                                                </SubagentSourceHeading>
                                            }>
                                            <section
                                                aria-label={t("capabilities.subagent.requiredCategory", { name: t(LABELS[tab]) })}
                                                className="space-y-1.5">
                                                {required.map(renderChoice)}
                                            </section>
                                        </SubagentCapabilityGroup>
                                    )}
                                    {[...sources].map(([source, items]) => (
                                        <SubagentCapabilityGroup
                                            heading={
                                                <SubagentSourceHeading>{items[0].sourceLabel ?? source}</SubagentSourceHeading>
                                            }
                                            key={source}>
                                            <div
                                                className={
                                                    tab === "tools"
                                                        ? "grid grid-cols-1 gap-1.5 min-[480px]:grid-cols-2"
                                                        : "space-y-1.5"
                                                }>
                                                {items.map(renderChoice)}
                                            </div>
                                        </SubagentCapabilityGroup>
                                    ))}
                                </SubagentCapabilityList>
                            )}
                        </div>
                    </div>
                    <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 border-t border-editor-group-border pt-3 text-[11px] text-description">
                        <span>
                            <CapabilityRichText
                                parts={[
                                    {
                                        name: "count",
                                        node: (
                                            <output aria-label={t("capabilities.subagent.activeRules")}>
                                                {counts("rules").active}
                                            </output>
                                        ),
                                    },
                                ]}
                                render={(slot) => t("capabilities.subagent.rulesCount", { count: slot("count") })}
                            />
                        </span>
                        <span>
                            <CapabilityRichText
                                parts={[
                                    {
                                        name: "count",
                                        node: (
                                            <output aria-label={t("capabilities.subagent.activeSkills")}>
                                                {counts("skills").active}
                                            </output>
                                        ),
                                    },
                                ]}
                                render={(slot) => t("capabilities.subagent.skillsCount", { count: slot("count") })}
                            />
                        </span>
                        <span>
                            <CapabilityRichText
                                parts={[
                                    {
                                        name: "count",
                                        node: (
                                            <output aria-label={t("capabilities.subagent.activeWorkflows")}>
                                                {counts("workflows").active}
                                            </output>
                                        ),
                                    },
                                ]}
                                render={(slot) => t("capabilities.subagent.workflowsCount", { count: slot("count") })}
                            />
                        </span>
                        <span>
                            <CapabilityRichText
                                parts={[
                                    {
                                        name: "count",
                                        node: (
                                            <output aria-label={t("capabilities.subagent.activeMcp")}>
                                                {counts("mcp").active}
                                            </output>
                                        ),
                                    },
                                ]}
                                render={(slot) => t("capabilities.subagent.mcpCount", { count: slot("count") })}
                            />
                        </span>
                    </div>
                    <p className="my-2 text-[11px] text-description">{t("capabilities.subagent.countHelp")}</p>
                </section>
            )}
            {(expanded || saving || error || refreshError) && (
                <div className="ml-6 mt-1">
                    <div
                        aria-label={t("capabilities.subagent.saveStatus")}
                        aria-live="polite"
                        className="text-xs text-description"
                        role="status">
                        {saving
                            ? t("capabilities.subagent.saving")
                            : error
                              ? t("capabilities.subagent.unsaved")
                              : refreshError
                                ? t("capabilities.subagent.unverified")
                                : saved
                                  ? t("capabilities.subagent.saved")
                                  : t("capabilities.subagent.noChanges")}
                    </div>
                    {error && (
                        <div className="mt-1 text-xs text-error" role="alert">
                            {error.kind === "save" &&
                                t("capabilities.subagent.saveError", {
                                    field:
                                        error.field === "profile" ? t("capabilities.subagent.profile") : t(LABELS[error.field]),
                                    reason: error.diagnostics,
                                })}
                        </div>
                    )}
                    {refreshError && (
                        <div className="mt-1 text-xs text-error" role="alert">
                            {t("capabilities.subagent.refreshError", { reason: refreshError.diagnostics })}
                            <Button className="ml-2" onClick={refresh} size="xs" variant="secondary">
                                {t("capabilities.subagent.retryRefresh")}
                            </Button>
                        </div>
                    )}
                </div>
            )}
        </div>
    )
}

// Reset expansion, directory requests, toggle intents and save subscriptions when
// a recycled row receives a different path; old async results cannot affect it.
const SubagentRow: React.FC<SubagentRowProps> = (props) => <SubagentRowContent key={props.agent.path} {...props} />

export default SubagentRow

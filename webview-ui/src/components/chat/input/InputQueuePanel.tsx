import {
    isResourceNode,
    type ResourceInputNode,
    resourceRefOf,
    type SemanticInputDocument,
} from "@shared/input-semantics/document"
import { StringRequest } from "@shared/proto/dline/common"
import {
    ChevronRightIcon,
    ChevronUpIcon,
    GripVerticalIcon,
    LoaderCircleIcon,
    PauseIcon,
    PencilIcon,
    PlayIcon,
    RotateCcwIcon,
    XIcon,
} from "lucide-react"
import { type ReactElement, useMemo, useState } from "react"
import { openTaskResource } from "@/components/chat/input/semantic-composer/resource-staging"
import { UserInputMarkdownBody } from "@/components/chat/UserInputMarkdownBody"
import { ResourceChip, type ResourceChipResolver, ResourceChipResolverContext } from "@/components/common/ResourceChip"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { UiTranslator } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { FileServiceClient } from "@/services/grpc-client"
import { markDocumentResources } from "@/services/input-semantics/highlight"
import { QueueModeIcon, SteeringModeIcon } from "./InputQueueModeIcons"

function classes(...values: Array<string | false | undefined>): string {
    return values.filter(Boolean).join(" ")
}

const STEERING_ACCENT = "var(--vscode-charts-orange, var(--vscode-errorForeground, #f14c4c))"

/** Delivery state of a retained entry, mirrored from the backend queue. */
export type InputQueuePanelMode = "queued" | "steering"

/** Presentation-only projection of one retained input. */
export interface InputQueuePanelEntry {
    readonly id: string
    readonly text: string
    readonly images: readonly string[]
    readonly files: readonly string[]
    readonly activeQuote?: string
    /** The entry's composed structure; recalled with it when the entry is edited. */
    readonly semanticInput?: SemanticInputDocument
    readonly mode: InputQueuePanelMode
    readonly editing?: boolean
    readonly paused?: boolean
    readonly syncing?: boolean
}

export interface InputQueuePanelProps {
    entries: readonly InputQueuePanelEntry[]
    /** Promote to steering or demote back to queued. Never delivers. */
    onToggleMode: (id: string) => void
    onSetPaused?: (id: string, paused: boolean) => void
    /** Pull the entry back into the composer for editing. */
    onEdit: (id: string) => void
    /** Release an edit without changing a pause or the entry's content. */
    onCancelEdit: (id: string) => void
    onRemove: (id: string) => void
    onReorder: (id: string, targetIndex: number) => void
}

/** Display names of an entry's attachments, split by kind. */
export interface QueuedAttachments {
    readonly images: readonly string[]
    readonly files: readonly string[]
}

const LEGACY_IMAGE_LABEL = "image"

function baseNameOf(path: string): string {
    return path.split(/[\\/]/).pop() || path
}

/**
 * The attachments an entry will deliver.
 *
 * An entry whose document holds resource nodes carries its attachments there,
 * and its flat `images`/`files` lists are only the delivery bridge Core
 * derives from those nodes, so they are never read beside them. A document
 * without resource nodes - an older text-only document, or no document at
 * all - leaves the flat lists as the only record of the attachments.
 */
export function queuedAttachmentsOf(entry: Pick<InputQueuePanelEntry, "images" | "files" | "semanticInput">): QueuedAttachments {
    const resources = entry.semanticInput?.nodes.filter(isResourceNode) ?? []
    if (resources.length > 0) {
        return {
            images: resources.filter((node) => node.kind === "image").map((node) => node.displayName),
            files: resources.filter((node) => node.kind === "file").map((node) => node.displayName),
        }
    }
    return { images: entry.images.map(() => LEGACY_IMAGE_LABEL), files: entry.files.map(baseNameOf) }
}

function attachmentSummary(attachments: QueuedAttachments, t: UiTranslator): string | undefined {
    return attachments.images.length + attachments.files.length > 0
        ? t("chatInput.queue.attachments", { images: attachments.images.length, files: attachments.files.length })
        : undefined
}

/** Resolve a queued entry's resource links to the resources its document still holds. */
function resourceChipResolverOf(document: SemanticInputDocument): ResourceChipResolver {
    return (entityId) => {
        const node = document.nodes.find(
            (candidate): candidate is ResourceInputNode => isResourceNode(candidate) && candidate.entityId === entityId,
        )
        if (!node) return undefined
        const resource = resourceRefOf(document, node)
        const openable = resource?.owner.kind === "task"
        return {
            node,
            resource,
            imagePreview: node.kind === "image",
            onOpen: openable ? () => void openTaskResource(resource) : undefined,
        }
    }
}

function LegacyImages({ images }: { images: readonly string[] }) {
    const { t } = useUiTranslation()
    return (
        <div className="flex flex-wrap gap-1 empty:hidden">
            {images.map((src, index) => {
                if (!/^data:image\/(?:png|jpeg|gif|webp|bmp);base64,[a-z0-9+/]+=*$/i.test(src)) return null
                const displayName = t("shell.thumbnails.imageAlt", { index: index + 1 })
                return (
                    <ResourceChip
                        imagePreview
                        key={displayName}
                        node={{ kind: "image", displayName, entityId: displayName, resourceId: displayName }}
                        onOpen={() => {
                            void FileServiceClient.openImage(StringRequest.create({ value: src })).catch(() =>
                                console.warn("Could not open queued image"),
                            )
                        }}
                        thumbnailUrl={src}
                    />
                )
            })}
        </div>
    )
}

/**
 * An entry's text, with each resource drawn as the chip the composer showed.
 *
 * The stored text names resources by stable id, which means nothing to a
 * reader, so an entry with a document is rendered from the document. A legacy
 * entry has only its text and shows it as written.
 */
function QueuedEntryBody({ entry }: { entry: InputQueuePanelEntry }) {
    const document = entry.semanticInput
    const markdown = useMemo(() => (document ? markDocumentResources(document) : entry.text), [document, entry.text])
    const resolver = useMemo(() => (document ? resourceChipResolverOf(document) : undefined), [document])
    return (
        <ResourceChipResolverContext.Provider value={resolver}>
            <UserInputMarkdownBody
                markdown={markdown}
                submittedEntities={document !== undefined}
                testId={`input-queue-markdown-${entry.id}`}
                variant={entry.mode === "steering" ? "steering-pending" : "queued-pending"}
            />
            {!document?.nodes.some(isResourceNode) && entry.images.length > 0 && <LegacyImages images={entry.images} />}
        </ResourceChipResolverContext.Provider>
    )
}

function QueueTip({ label, children }: { label: string; children: ReactElement }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>{children}</TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
        </Tooltip>
    )
}

/**
 * Collapsed summary plus a portalled, collision-aware list of retained input.
 *
 * The open list is anchored to the queue bar itself and opens directly above
 * it, covering the auto-approve bar and the bottom of the chat.
 */
export function InputQueuePanel({
    entries,
    onToggleMode,
    onSetPaused,
    onEdit,
    onCancelEdit,
    onRemove,
    onReorder,
}: InputQueuePanelProps) {
    const { t } = useUiTranslation()
    const [expanded, setExpanded] = useState(false)
    const [draggingId, setDraggingId] = useState<string>()

    if (entries.length === 0) {
        return null
    }

    const Chevron = expanded ? ChevronUpIcon : ChevronRightIcon
    const steeringCount = entries.filter((entry) => entry.mode === "steering").length
    const pausedCount = entries.filter((entry) => entry.paused).length
    const syncing = entries.some((entry) => entry.syncing)
    const syncLabel = (
        <span className="inline-flex shrink-0 items-center gap-1 text-xs normal-case text-description" role="status">
            <LoaderCircleIcon aria-hidden="true" className="size-3 motion-safe:animate-spin" />
            {t("chatInput.queue.syncing")}
        </span>
    )

    return (
        <div className="composer-queue w-full min-w-0 pb-1" data-testid="input-queue-root">
            <Popover onOpenChange={setExpanded} open={expanded}>
                <PopoverTrigger asChild>
                    <button
                        aria-expanded={expanded}
                        className="flex w-full items-center gap-1.5 appearance-none border-0 bg-transparent px-3 py-1 text-left text-xs text-(--vscode-foreground) [&>span]:leading-5"
                        data-testid="input-queue-toggle"
                        type="button">
                        <Chevron aria-hidden="true" className="size-[15px] shrink-0" />
                        <span>{t("chatInput.queue.count", { count: entries.length })}</span>
                        {steeringCount > 0 ? (
                            <span className="ms-[1ch]" style={{ color: STEERING_ACCENT }}>
                                {t("chatInput.queue.steeringCount", { count: steeringCount })}
                            </span>
                        ) : null}
                        {pausedCount > 0 && (
                            <span className="ms-[1ch] text-(--queue-pause)">
                                {t("chatInput.queue.pausedCount", { count: pausedCount })}
                            </span>
                        )}
                        {syncing && syncLabel}
                    </button>
                </PopoverTrigger>

                <PopoverContent
                    align="start"
                    aria-label={t("chatInput.queue.queued")}
                    className="queue-overlay flex w-(--radix-popover-trigger-width) flex-col overflow-y-auto overscroll-contain rounded-t-chat rounded-b-none border-0 p-0 text-xs text-foreground shadow-lg"
                    collisionPadding={8}
                    data-testid="input-queue-overlay"
                    onOpenAutoFocus={(event) => {
                        // Focus the list, not the first action and its keyboard tooltip.
                        if (!(event.currentTarget instanceof HTMLElement)) return
                        event.preventDefault()
                        event.currentTarget.focus({ preventScroll: true })
                    }}
                    role="listbox"
                    // The list meets the queue toggle with no gap and no arrow: the auto-approve
                    // bar sits right above the toggle, and any gap left a strip of it visible
                    // beneath the open list.
                    showArrow={false}
                    side="top"
                    sideOffset={0}
                    style={{
                        // Back translucent theme colors with an opaque layer over the approval bar.
                        backgroundColor: "var(--vscode-editor-background, #1e1e1e)",
                        backgroundImage: "linear-gradient(var(--queue-surface), var(--queue-surface))",
                        maxHeight: "min(60vh, 480px, var(--radix-popover-content-available-height))",
                    }}>
                    {entries.map((entry, index) => {
                        const attachments = queuedAttachmentsOf(entry)
                        const summary = attachmentSummary(attachments, t)
                        const pauseLabel = t(entry.paused ? "chatInput.queue.resume" : "chatInput.queue.pause")
                        const modeLabel = t(entry.mode === "steering" ? "chatInput.queue.return" : "chatInput.queue.nextRound")
                        return (
                            <div
                                aria-busy={entry.syncing}
                                aria-selected={entry.mode === "steering"}
                                className={classes(
                                    "group w-full min-w-0 shrink-0 border-b border-foreground/15 px-3.5 py-1.5 text-left text-xs text-foreground",
                                    entry.editing && "italic",
                                    draggingId === entry.id && "opacity-40",
                                )}
                                data-editing={entry.editing ? "true" : "false"}
                                data-mode={entry.mode}
                                data-paused={entry.paused === true}
                                data-testid={`input-queue-entry-${entry.id}`}
                                draggable={!entry.syncing}
                                key={entry.id}
                                onDragEnd={() => setDraggingId(undefined)}
                                onDragOver={(event) => !entry.syncing && event.preventDefault()}
                                onDragStart={(event) => (entry.syncing ? event.preventDefault() : setDraggingId(entry.id))}
                                onDrop={() => {
                                    if (!entry.syncing && draggingId && draggingId !== entry.id) {
                                        onReorder(draggingId, index)
                                    }
                                    setDraggingId(undefined)
                                }}
                                role="option"
                                // Roving tabindex: the row is programmatically focusable for
                                // assistive tech without adding a tab stop per queue entry.
                                tabIndex={-1}>
                                <header
                                    className={classes(
                                        "mb-1 flex flex-wrap items-center gap-1 text-[10px] font-medium uppercase tracking-wide",
                                        entry.mode === "steering"
                                            ? "text-(--vscode-charts-orange,var(--vscode-errorForeground))"
                                            : "text-(--vscode-descriptionForeground)",
                                    )}>
                                    {!entry.syncing && <GripVerticalIcon className="size-3 shrink-0 cursor-grab" />}
                                    <span>
                                        {t(entry.mode === "steering" ? "chatInput.queue.steering" : "chatInput.queue.queued")}
                                    </span>
                                    {entry.syncing && syncLabel}
                                    {entry.paused && (
                                        <span className="text-(--queue-pause) normal-case">{t("chatInput.queue.paused")}</span>
                                    )}
                                    {entry.editing ? <span className="normal-case">{t("chatInput.queue.editing")}</span> : null}
                                    {summary ? (
                                        <span
                                            className="ml-auto shrink-0 normal-case"
                                            data-testid={`input-queue-attachments-${entry.id}`}
                                            title={[...attachments.images, ...attachments.files].join(", ")}>
                                            {summary}
                                        </span>
                                    ) : null}
                                </header>
                                <QueuedEntryBody entry={entry} />
                                <footer className="mt-1 flex items-center justify-end gap-1" hidden={entry.syncing}>
                                    {onSetPaused && (
                                        <QueueTip label={pauseLabel}>
                                            <button
                                                aria-label={pauseLabel}
                                                className="input-icon-button grid size-[18px] shrink-0 cursor-pointer place-items-center rounded-[3px] border-0 bg-transparent p-0"
                                                data-testid={`input-queue-pause-${entry.id}`}
                                                disabled={entry.syncing}
                                                onClick={() => onSetPaused(entry.id, !entry.paused)}
                                                style={
                                                    entry.paused ? { backgroundColor: "#f4d979", color: "#352904" } : undefined
                                                }
                                                type="button">
                                                {entry.paused ? (
                                                    <PlayIcon className="size-3" />
                                                ) : (
                                                    <PauseIcon className="size-3" />
                                                )}
                                            </button>
                                        </QueueTip>
                                    )}
                                    <QueueTip label={modeLabel}>
                                        <button
                                            aria-label={modeLabel}
                                            className={classes(
                                                "input-icon-button relative grid size-[18px] shrink-0 place-items-center rounded-[3px] appearance-none border-0 p-0 transition-[background-color,color,box-shadow] duration-200 ease-out",
                                                entry.mode === "steering"
                                                    ? "text-(--vscode-button-foreground,#fff)"
                                                    : "bg-transparent",
                                            )}
                                            data-testid={`input-queue-send-${entry.id}`}
                                            disabled={entry.syncing}
                                            onClick={() => onToggleMode(entry.id)}
                                            style={
                                                entry.mode === "steering"
                                                    ? {
                                                          backgroundColor: STEERING_ACCENT,
                                                          boxShadow: "inset 0 1px 2px rgba(0, 0, 0, 0.4)",
                                                      }
                                                    : undefined
                                            }
                                            type="button">
                                            <QueueModeIcon
                                                className={classes(
                                                    "col-start-1 row-start-1 size-4 transition-[opacity,transform] duration-200 ease-out",
                                                    entry.mode === "steering"
                                                        ? "-translate-x-1 scale-90 opacity-0"
                                                        : "translate-x-0 scale-100 opacity-100",
                                                )}
                                                data-testid={`input-queue-queue-icon-${entry.id}`}
                                            />
                                            <SteeringModeIcon
                                                className={classes(
                                                    "col-start-1 row-start-1 size-4 transition-[opacity,transform] duration-200 ease-out",
                                                    entry.mode === "steering"
                                                        ? "translate-x-0 scale-100 opacity-100"
                                                        : "translate-x-1 scale-90 opacity-0",
                                                )}
                                                data-testid={`input-queue-steer-icon-${entry.id}`}
                                            />
                                        </button>
                                    </QueueTip>
                                    {/* An entry under edit is held back from delivery, so it needs a
								    way out that does not require sending or deleting it. */}
                                    {entry.editing ? (
                                        <button
                                            aria-label={t("chatInput.queue.cancelEdit")}
                                            className="input-icon-button shrink-0 appearance-none border-0 bg-transparent p-0"
                                            data-testid={`input-queue-cancel-edit-${entry.id}`}
                                            disabled={entry.syncing}
                                            onClick={() => onCancelEdit(entry.id)}
                                            type="button">
                                            <RotateCcwIcon className="size-3" />
                                        </button>
                                    ) : (
                                        <button
                                            aria-label={t("chatInput.queue.edit")}
                                            className="input-icon-button shrink-0 appearance-none border-0 bg-transparent p-0"
                                            data-testid={`input-queue-edit-${entry.id}`}
                                            disabled={entry.syncing}
                                            onClick={() => onEdit(entry.id)}
                                            type="button">
                                            <PencilIcon className="size-3" />
                                        </button>
                                    )}
                                    <button
                                        aria-label={t("chatInput.queue.remove")}
                                        className="input-icon-button shrink-0 appearance-none border-0 bg-transparent p-0"
                                        data-testid={`input-queue-remove-${entry.id}`}
                                        disabled={entry.syncing}
                                        onClick={() => onRemove(entry.id)}
                                        type="button">
                                        <XIcon className="size-3" />
                                    </button>
                                </footer>
                            </div>
                        )
                    })}
                </PopoverContent>
            </Popover>
        </div>
    )
}

import type { ImageGenerationPresentationV1 } from "@shared/image-generation"
import { StringRequest } from "@shared/proto/dline/common"
import { ImageArtifactRequest, ImagePreviewRequest } from "@shared/proto/dline/ui"
import { ChevronRightIcon, CopyIcon, LoaderCircleIcon, Maximize2Icon, Minimize2Icon, PaperclipIcon } from "lucide-react"
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react"
import { type UiMessageKey } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { FileServiceClient, UiServiceClient } from "@/services/grpc-client"
import { TOOL_RESPONSE_SCROLL_CLASS } from "./constants"
import {
    StatusLabel,
    StatusRail,
    statusTone,
    ToolStatusIcon,
    toolDetail,
    toolHeader,
    toolIcon,
    toolRow,
    toolToggle,
} from "./ToolPresentation"

function ImageBrushIcon({ status }: { status: string }) {
    return (
        <svg
            aria-hidden="true"
            className={cn(toolIcon, statusTone(status))}
            data-testid="image-generation-icon"
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.8"
            viewBox="0 0 24 24">
            <path d="M10 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2v2" />
            <circle cx="7" cy="8" r="1.5" />
            <path d="m2 17 5-5 3 3 4-5 1 1M15 16l5.5-7a1.4 1.4 0 0 1 2 2L17 18" />
            <path d="M17 18c0 3-2.5 4-6 3 2-1 1-4 3-5 1.4-.6 3 .5 3 2Z" />
        </svg>
    )
}

interface ImageGenerationRowProps {
    presentation: ImageGenerationPresentationV1
    isExpanded: boolean
    onAddToInput?: (text: string) => void
    onToggleExpand: () => void
}

interface ArtifactPreviewState {
    dataUrl?: string
    error?: string | { kind: "unavailable" }
}

function bytesToBase64(bytes: Uint8Array): string {
    const chunks: string[] = []
    const chunkSize = 0x8000
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        chunks.push(String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length))))
    }
    return btoa(chunks.join(""))
}

const STATUS_LABEL_KEYS = {
    awaiting_approval: "chatRows.image.status.awaitingApproval",
    queued: "chatRows.image.status.queued",
    started: "chatRows.image.status.started",
    preview: "chatRows.image.status.preview",
    completed: "chatRows.image.status.completed",
    failed: "chatRows.image.status.failed",
    cancelled: "chatRows.image.status.cancelled",
    rejected: "chatRows.image.status.rejected",
} as const satisfies Record<ImageGenerationPresentationV1["status"], UiMessageKey>

type ImageDisplayMode = "fit" | "fill"

interface ImageSurfaceProps {
    alt: string
    dataUrl?: string
    displayMode: ImageDisplayMode
    error?: ArtifactPreviewState["error"]
    height: number
    onActivate?: () => void
    width: number
}

function ImageSurface({ alt, dataUrl, displayMode, error, height, onActivate, width }: ImageSurfaceProps) {
    const { t } = useUiTranslation()
    const activateFromKeyboard = (event: KeyboardEvent<HTMLImageElement>) => {
        if (!onActivate || (event.key !== "Enter" && event.key !== " ")) return
        event.preventDefault()
        onActivate()
    }

    return (
        <div
            className={displayMode === "fit" ? "w-full overflow-hidden" : "h-64 w-full overflow-hidden"}
            style={displayMode === "fit" ? { aspectRatio: `${width} / ${height}`, maxHeight: "60vh" } : { maxHeight: "60vh" }}>
            {dataUrl ? (
                <img
                    alt={alt}
                    className={`block h-full w-full ${displayMode === "fit" ? "object-contain" : "object-cover"} ${onActivate ? "cursor-zoom-in" : ""}`}
                    data-display-mode={displayMode}
                    onClick={onActivate}
                    onKeyDown={activateFromKeyboard}
                    src={dataUrl}
                    tabIndex={onActivate ? 0 : undefined}
                />
            ) : error ? (
                <div className="flex h-full min-h-32 items-center justify-center p-3 text-xs text-error">
                    {typeof error === "string" ? error : t("chatRows.image.loadFailed")}
                </div>
            ) : (
                <div className="flex h-full min-h-32 items-center justify-center">
                    <LoaderCircleIcon
                        aria-label={t("chatRows.image.loadingPreview", { label: alt.toLowerCase() })}
                        className="size-5 animate-spin"
                    />
                </div>
            )}
        </div>
    )
}

export default function ImageGenerationRow({ presentation, isExpanded, onAddToInput, onToggleExpand }: ImageGenerationRowProps) {
    const { t } = useUiTranslation()
    const [previews, setPreviews] = useState<Record<string, ArtifactPreviewState>>({})
    const [displayMode, setDisplayMode] = useState<ImageDisplayMode>("fit")
    const artifacts = useMemo(() => presentation.artifacts ?? [], [presentation.artifacts])
    const transientPreviews = useMemo(
        () =>
            [...(presentation.previews ?? (presentation.preview ? [presentation.preview] : []))].sort(
                (left, right) => left.sequence - right.sequence,
            ),
        [presentation.preview, presentation.previews],
    )
    const latestTransientPreview = artifacts.length === 0 ? transientPreviews.at(-1) : undefined
    // Previews are ephemeral: the extension deletes them as soon as a request
    // stops running, so a failed load will keep failing. Identity is tracked
    // separately from `previews` because that state is what the effect writes,
    // and reading it here would re-trigger the effect it just satisfied.
    const requestedPreviewIds = useRef(new Set<string>())
    const artifactIds = useMemo(() => artifacts.map((artifact) => artifact.id).join("\u0000"), [artifacts])
    const latestTransientPreviewId = latestTransientPreview?.id

    useEffect(() => {
        let active = true
        const load = (id: string, contentPromise: Promise<{ data: Uint8Array; mimeType: string }>) => {
            void contentPromise
                .then((content) => {
                    if (!active) return
                    const bytes = content.data instanceof Uint8Array ? content.data : new Uint8Array(content.data)
                    setPreviews((current) => ({
                        ...current,
                        [id]: { dataUrl: `data:${content.mimeType};base64,${bytesToBase64(bytes)}` },
                    }))
                })
                .catch((error: unknown) => {
                    if (!active) return
                    setPreviews((current) => ({
                        ...current,
                        [id]: { error: error instanceof Error ? error.message : { kind: "unavailable" } },
                    }))
                })
        }

        for (const artifact of artifacts) {
            load(artifact.id, UiServiceClient.getImageArtifact(ImageArtifactRequest.create({ artifactId: artifact.id })))
        }
        if (latestTransientPreviewId && !requestedPreviewIds.current.has(latestTransientPreviewId)) {
            requestedPreviewIds.current.add(latestTransientPreviewId)
            load(
                latestTransientPreviewId,
                UiServiceClient.getImagePreview(ImagePreviewRequest.create({ previewId: latestTransientPreviewId })),
            )
        }
        return () => {
            active = false
        }
        // `artifactIds` and `latestTransientPreviewId` are the identities that decide
        // what to fetch; depending on the arrays themselves would refetch on every
        // state broadcast, because each broadcast rebuilds them.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [artifactIds, latestTransientPreviewId])

    const status = {
        queued: "pending",
        awaiting_approval: "awaiting_approval",
        started: "running",
        preview: "running",
        completed: "completed",
        failed: "failed",
        rejected: "cancelled",
        cancelled: "cancelled",
    }[presentation.status]
    const fitActionLabel = displayMode === "fit" ? t("chatRows.image.fill") : t("chatRows.image.keepRatio")

    return (
        <div className={toolRow} data-testid="image-generation">
            {isExpanded && <StatusRail status={status} testId="image-generation-accent" />}
            <div className={cn(toolHeader, isExpanded && "bg-foreground/5")}>
                <button
                    aria-expanded={isExpanded}
                    aria-label={isExpanded ? t("chatRows.image.collapse") : t("chatRows.image.expand")}
                    className={cn(toolToggle, "gap-1 leading-5")}
                    onClick={onToggleExpand}
                    type="button">
                    <ImageBrushIcon status={status} />
                    <ToolStatusIcon status={status} testId="image-generation-status" />
                    <StatusLabel label={t(STATUS_LABEL_KEYS[presentation.status])} status={status} />
                    <ChevronRightIcon className={cn("size-3.5 shrink-0 text-description", isExpanded && "rotate-90")} />
                    {!isExpanded && <span className="min-w-0 truncate text-description">{presentation.prompt}</span>}
                </button>
            </div>
            {isExpanded && (
                <div
                    className={cn(toolDetail, "space-y-3 p-2", TOOL_RESPONSE_SCROLL_CLASS)}
                    data-testid="image-generation-scroll">
                    <div className="whitespace-pre-wrap break-words text-sm">{presentation.prompt}</div>
                    {presentation.count > 1 && (
                        <div className="text-xs text-description">{t("chatRows.image.count", { count: presentation.count })}</div>
                    )}
                    {presentation.modelId && (
                        <div className="text-xs text-description">
                            {presentation.providerId ? `${presentation.providerId} · ` : ""}
                            {presentation.modelId}
                        </div>
                    )}
                    {presentation.error && <div className="text-sm text-error">{presentation.error.message}</div>}
                    {latestTransientPreview && (
                        <div
                            className="overflow-hidden rounded"
                            data-preview-sequence={latestTransientPreview.sequence}
                            data-testid="image-generation-partial-preview">
                            <div className="flex items-center justify-between gap-2 border-b border-input-border px-2 py-1.5 text-xs text-description">
                                <span>
                                    {t("chatRows.image.partialMeta", {
                                        width: latestTransientPreview.width,
                                        height: latestTransientPreview.height,
                                        sequence: latestTransientPreview.sequence + 1,
                                    })}
                                </span>
                                <button
                                    aria-label={fitActionLabel}
                                    className="rounded p-1 hover:bg-toolbar-hover"
                                    onClick={() => setDisplayMode((current) => (current === "fit" ? "fill" : "fit"))}
                                    type="button">
                                    {displayMode === "fit" ? (
                                        <Maximize2Icon className="size-3.5" />
                                    ) : (
                                        <Minimize2Icon className="size-3.5" />
                                    )}
                                </button>
                            </div>
                            <ImageSurface
                                alt={t("chatRows.image.partialAlt", { sequence: latestTransientPreview.sequence + 1 })}
                                dataUrl={previews[latestTransientPreview.id]?.dataUrl}
                                displayMode={displayMode}
                                error={previews[latestTransientPreview.id]?.error}
                                height={latestTransientPreview.height}
                                width={latestTransientPreview.width}
                            />
                        </div>
                    )}
                    {artifacts.length > 0 && (
                        <div className="grid grid-cols-1 gap-3" data-testid="image-generation-artifacts">
                            {artifacts.map((artifact, index) => {
                                const preview = previews[artifact.id]
                                return (
                                    <div className="overflow-hidden rounded" key={artifact.id}>
                                        <div className="flex items-center gap-1 border-b border-input-border px-2 py-1.5 text-xs text-description">
                                            <div className="min-w-0 flex-1">
                                                {t("chatRows.image.artifactMeta", {
                                                    width: artifact.width,
                                                    height: artifact.height,
                                                    format: artifact.format.toUpperCase(),
                                                })}
                                            </div>
                                            <button
                                                aria-label={fitActionLabel}
                                                className="rounded p-1 hover:bg-toolbar-hover"
                                                onClick={() => setDisplayMode((current) => (current === "fit" ? "fill" : "fit"))}
                                                type="button">
                                                {displayMode === "fit" ? (
                                                    <Maximize2Icon className="size-3.5" />
                                                ) : (
                                                    <Minimize2Icon className="size-3.5" />
                                                )}
                                            </button>
                                            <button
                                                aria-label={t("chatRows.common.copyArtifactId")}
                                                className="rounded p-1 hover:bg-toolbar-hover"
                                                onClick={() =>
                                                    void FileServiceClient.copyToClipboard(
                                                        StringRequest.create({ value: artifact.id }),
                                                    )
                                                }
                                                type="button">
                                                <CopyIcon className="size-3.5" />
                                            </button>
                                            <button
                                                aria-label={t("chatRows.common.useAsReference")}
                                                className="rounded p-1 hover:bg-toolbar-hover disabled:opacity-50"
                                                disabled={!onAddToInput}
                                                onClick={() =>
                                                    onAddToInput?.(
                                                        `Use image artifact ${artifact.id} as a reference for the next image generation.`,
                                                    )
                                                }
                                                type="button">
                                                <PaperclipIcon className="size-3.5" />
                                            </button>
                                        </div>
                                        <ImageSurface
                                            alt={t("chatRows.image.artifactAlt", { index: index + 1 })}
                                            dataUrl={preview?.dataUrl}
                                            displayMode={displayMode}
                                            error={preview?.error}
                                            height={artifact.height}
                                            onActivate={() =>
                                                void UiServiceClient.openImageArtifact(
                                                    ImageArtifactRequest.create({ artifactId: artifact.id }),
                                                )
                                            }
                                            width={artifact.width}
                                        />
                                    </div>
                                )
                            })}
                        </div>
                    )}
                </div>
            )}
        </div>
    )
}

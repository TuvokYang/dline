import { createHash } from "node:crypto"
import { z } from "zod"

export const FILE_LIMIT = 128
export const FILE_BYTES = 256 * 1024
export const REVISION_BYTES = 2 * 1024 * 1024
export const DOCUMENT_BYTES = 16 * 1024 * 1024
export const REVISION_LIMIT = 256

const DEVICE_NAME = /^(?:aux|con|nul|prn|com[1-9]|lpt[1-9])(?:\.|$)/i
const SEGMENT = /^[a-z0-9._-]{1,120}$/i

export function isVirtualPath(value: string): boolean {
    return (
        value.length <= 240 &&
        value.split("/").every((part) => SEGMENT.test(part) && !part.endsWith(".") && !DEVICE_NAME.test(part))
    )
}

export const virtualPath = z.string().refine(isVirtualPath)
export const revisionId = z.string().uuid()
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const framework = z.enum(["html", "react", "vue", "angular"])
const title = z.string().trim().min(1).max(120)
const content = z.string().refine((value) => Buffer.byteLength(value, "utf8") <= FILE_BYTES)
const file = z.object({ path: virtualPath, content }).strict()
const edit = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("add"), ...file.shape }).strict(),
    z.object({ kind: z.literal("replace"), ...file.shape }).strict(),
    z.object({ kind: z.literal("delete"), path: virtualPath }).strict(),
])

export const previewChange = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("create"), title, framework, files: z.array(file).min(1).max(FILE_LIMIT) }).strict(),
    z
        .object({
            kind: z.literal("update"),
            previewId: revisionId,
            baseId: revisionId,
            derive: z.boolean().optional(),
            edits: z.array(edit).min(1).max(FILE_LIMIT),
        })
        .strict(),
])
export type PreviewChange = z.infer<typeof previewChange>
export type PreviewFile = z.infer<typeof file>

export const previewDraft = z
    .object({ previewId: revisionId, baseId: revisionId, files: z.array(file).min(1).max(FILE_LIMIT) })
    .strict()
export type PreviewDraft = z.infer<typeof previewDraft>

const revision = z
    .object({
        previewId: revisionId,
        versionId: revisionId,
        parentId: revisionId.nullable(),
        title,
        framework,
        files: z
            .array(z.object({ path: virtualPath, digest, bytes: z.number().int().min(0).max(FILE_BYTES) }))
            .min(1)
            .max(FILE_LIMIT),
        requestId: z.string().min(1).max(512),
        fingerprint: digest,
    })
    .strict()
export type PreviewRevision = z.infer<typeof revision>
export type PreviewSummary = Omit<PreviewRevision, "requestId" | "fingerprint">

export const previewDocument = z
    .object({
        schemaVersion: z.literal(1),
        taskId: z.string().min(1),
        revisions: z.array(revision).max(REVISION_LIMIT),
        blobs: z.record(digest, content),
    })
    .strict()
export type PreviewDocument = z.infer<typeof previewDocument>

export type PreviewErrorCode =
    | "invalid_input"
    | "read_only"
    | "version_missing"
    | "version_conflict"
    | "call_conflict"
    | "capacity_exceeded"
    | "storage_invalid"

export class PreviewError extends Error {
    constructor(
        readonly code: PreviewErrorCode,
        message: string,
    ) {
        super(message)
        this.name = "PreviewError"
    }
}

export function hashText(text: string): string {
    return createHash("sha256").update(text, "utf8").digest("hex")
}

export function validateFiles(files: readonly PreviewFile[]): void {
    const paths = new Set(files.map((entry) => entry.path.toLowerCase()))
    if (files.length === 0 || paths.size !== files.length) {
        throw new PreviewError("invalid_input", "A preview must contain files with unique paths.")
    }
    let bytes = 0
    for (const file of files) {
        const segments = file.path.toLowerCase().split("/")
        for (let index = 1; index < segments.length; index++) {
            if (paths.has(segments.slice(0, index).join("/"))) {
                throw new PreviewError("invalid_input", "A preview path is both a file and a directory.")
            }
        }
        bytes += Buffer.byteLength(file.content, "utf8")
    }
    if (files.length > FILE_LIMIT || bytes > REVISION_BYTES) {
        throw new PreviewError("capacity_exceeded", "Preview files exceed the revision limit.")
    }
}

import type { SemanticInputDocument } from "./input-semantics/document"

/**
 * The draft a mode transition carries.
 *
 * When `semanticInput` is present it is the only semantic truth: its nodes keep
 * the commands, mentions, literals and resource references the user composed.
 * `message`, `images` and `files` are the legacy mirror older clients send;
 * they are never parsed again while a document is present.
 *
 * The mode switch RPC validates the document before it can become a reply.
 */
export interface ChatContent {
    message?: string
    images?: string[]
    files?: string[]
    semanticInput?: SemanticInputDocument
}

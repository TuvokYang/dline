import { type ClineStorageMessage, imageSourceToUrl } from "@/shared/messages/content"

/** One text or image block of the Mistral chat-completions content array. */
export type MistralContentPart = { type: "text"; text: string } | { type: "image_url"; imageUrl: { url: string } }

/**
 * One message as the Mistral chat-completions API accepts it.
 *
 * The wire shape is declared here instead of imported from the vendor SDK:
 * message assembly belongs to this transform, and importing the SDK for four
 * type names pulled its optional voice transport into the extension bundle.
 */
export interface MistralMessage {
    role: "system" | "user" | "assistant" | "tool"
    content: string | MistralContentPart[]
}

export function convertToMistralMessages(anthropicMessages: ClineStorageMessage[]): MistralMessage[] {
    const mistralMessages: MistralMessage[] = []
    for (const anthropicMessage of anthropicMessages) {
        if (typeof anthropicMessage.content === "string") {
            mistralMessages.push({
                role: anthropicMessage.role,
                content: anthropicMessage.content,
            })
        } else {
            if (anthropicMessage.role === "user") {
                // Filter to only include text and image blocks
                const textAndImageBlocks = anthropicMessage.content.filter(
                    (part) => part.type === "text" || part.type === "image",
                )

                if (textAndImageBlocks.length > 0) {
                    mistralMessages.push({
                        role: "user",
                        content: textAndImageBlocks.map((part) => {
                            if (part.type === "image") {
                                return {
                                    type: "image_url",
                                    imageUrl: {
                                        url: imageSourceToUrl(part.source),
                                    },
                                }
                            }
                            return { type: "text", text: part.text }
                        }),
                    })
                }
            } else if (anthropicMessage.role === "assistant") {
                // Only process text blocks - assistant cannot send images or other content types in Mistral's API format
                const textBlocks = anthropicMessage.content.filter((part) => part.type === "text")

                if (textBlocks.length > 0) {
                    const content = textBlocks.map((part) => part.text).join("\n")

                    mistralMessages.push({
                        role: "assistant",
                        content,
                    })
                }
            }
        }
    }

    return mistralMessages
}

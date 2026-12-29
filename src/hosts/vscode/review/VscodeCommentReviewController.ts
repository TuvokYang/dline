import * as vscode from "vscode"
import { sendAddToInputEvent } from "@/core/controller/ui/subscribeToAddToInput"
import { WebviewProvider } from "@/core/webview"
import { CommentReviewController, type OnReplyCallback, type ReviewComment } from "@/integrations/editor/CommentReviewController"
import { ExtensionRegistryInfo } from "@/registry"
import { Logger } from "@/shared/services/Logger"
import { createDiffDocumentUri, DIFF_VIEW_URI_SCHEME } from "../VscodeDiffViewProvider"

/**
 * The avatar a comment thread shows for Dline.
 *
 * VS Code accepts only an image URI here, so the packaged product icon identifies
 * the author. It resolves from the installed extension rather than another
 * project's hosted avatar, and staying lazy keeps activation order irrelevant.
 */
function dlineAvatarUri(): vscode.Uri {
    const extension = vscode.extensions.getExtension(ExtensionRegistryInfo.id)
    const root = extension?.extensionUri ?? vscode.Uri.file("")
    return vscode.Uri.joinPath(root, "assets", "icons", "icon.png")
}

/**
 * VS Code implementation of CommentReviewController.
 *
 * Uses VS Code's Comment API to create inline comment threads on files.
 * Comments appear in VS Code's Comments Panel and inline in editors.
 */
export class VscodeCommentReviewController extends CommentReviewController implements vscode.Disposable {
    private commentController: vscode.CommentController
    private threads: Map<string, vscode.CommentThread> = new Map()
    /** Maps thread to its absolute file path (needed because virtual URIs don't contain the full path) */
    private threadFilePaths: Map<vscode.CommentThread, string> = new Map()
    private onReplyCallback?: OnReplyCallback
    private disposables: vscode.Disposable[] = []

    /** The currently streaming comment thread */
    private streamingThread: vscode.CommentThread | null = null
    private streamingContent = ""

    constructor() {
        super()
        // Create the comment controller
        this.commentController = vscode.comments.createCommentController(
            ExtensionRegistryInfo.commentControllerId,
            `${ExtensionRegistryInfo.displayName} AI Review`,
        )

        // Configure options for the reply input
        this.commentController.options = {
            placeHolder: "Ask a question about this code...",
            prompt: `Reply to ${ExtensionRegistryInfo.displayName}`,
        }

        // Configure the commenting range provider (optional - allows commenting on any line)
        this.commentController.commentingRangeProvider = {
            provideCommentingRanges: (document: vscode.TextDocument, _token: vscode.CancellationToken): vscode.Range[] => {
                // Allow commenting on any line in the document
                const lineCount = document.lineCount
                return [new vscode.Range(0, 0, lineCount - 1, 0)]
            },
        }

        // Register reply command - this is called when user clicks the Reply button
        this.disposables.push(
            vscode.commands.registerCommand(
                ExtensionRegistryInfo.commands.ReviewCommentReply,
                async (reply: vscode.CommentReply) => {
                    await this.handleReply(reply)
                },
            ),
        )

        // Register add to chat command - sends the conversation to Cline's main chat
        this.disposables.push(
            vscode.commands.registerCommand(
                ExtensionRegistryInfo.commands.ReviewCommentAddToChat,
                async (thread: vscode.CommentThread) => {
                    await this.handleAddToChat(thread)
                },
            ),
        )
    }

    /**
     * Set the callback for handling user replies
     */
    setOnReplyCallback(callback: OnReplyCallback): void {
        this.onReplyCallback = callback
    }

    /**
     * Ensure the comments.openView setting is set to "never" to prevent
     * the Comments panel from auto-opening when comments are added.
     */
    async ensureCommentsViewDisabled(): Promise<void> {
        const config = vscode.workspace.getConfiguration("comments")
        const currentValue = config.get<string>("openView")
        if (currentValue !== "never") {
            await config.update("openView", "never", vscode.ConfigurationTarget.Global)
        }
    }

    /**
     * Add a review comment to a file
     */
    addReviewComment(comment: ReviewComment): void {
        // Use virtual diff URI if relativePath and fileContent are provided
        // This allows comments to attach to the diff view's virtual documents
        let uri: vscode.Uri
        if (comment.relativePath && comment.fileContent !== undefined) {
            uri = createDiffDocumentUri(comment.filePath, comment.fileContent)
        } else {
            uri = vscode.Uri.file(comment.filePath)
        }
        const range = new vscode.Range(
            new vscode.Position(comment.startLine, 0),
            new vscode.Position(comment.endLine, Number.MAX_SAFE_INTEGER),
        )

        // Create the comment object
        const commentObj: vscode.Comment = {
            body: new vscode.MarkdownString(comment.comment),
            mode: vscode.CommentMode.Preview,
            author: {
                name: "Dline",
                iconPath: dlineAvatarUri(),
            },
        }

        // Create the thread
        const thread = this.commentController.createCommentThread(uri, range, [commentObj])

        // Configure thread
        thread.canReply = true
        thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded

        // Store for later management
        const threadKey = this.getThreadKey(comment.filePath, comment.startLine, comment.endLine)
        this.threads.set(threadKey, thread)
        // Store absolute file path for reply handling (virtual URIs don't contain the full path)
        this.threadFilePaths.set(thread, comment.filePath)
    }

    /**
     * Start a streaming review comment - creates the thread immediately with placeholder text
     * @param revealComment - If true, opens the document and scrolls to show the comment (default: false)
     */
    startStreamingComment(
        filePath: string,
        startLine: number,
        endLine: number,
        relativePath?: string,
        fileContent?: string,
        revealComment = false,
    ): void {
        // Use virtual diff URI if relativePath and fileContent are provided
        let uri: vscode.Uri
        if (relativePath && fileContent !== undefined) {
            uri = createDiffDocumentUri(filePath, fileContent)
        } else {
            uri = vscode.Uri.file(filePath)
        }
        const range = new vscode.Range(new vscode.Position(startLine, 0), new vscode.Position(endLine, Number.MAX_SAFE_INTEGER))

        // Create with placeholder
        const commentObj: vscode.Comment = {
            body: new vscode.MarkdownString("_Thinking..._"),
            mode: vscode.CommentMode.Preview,
            author: {
                name: "Dline",
                iconPath: dlineAvatarUri(),
            },
        }

        // Create the thread
        const thread = this.commentController.createCommentThread(uri, range, [commentObj])
        thread.canReply = true
        thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded

        // Store for streaming updates
        this.streamingThread = thread
        this.streamingContent = ""

        // Store for later management
        const threadKey = this.getThreadKey(filePath, startLine, endLine)
        this.threads.set(threadKey, thread)
        this.threadFilePaths.set(thread, filePath)

        // Open the virtual document and scroll to show the comment in center (only if requested)
        if (revealComment) {
            this.revealCommentInDocument(thread)
        }
    }

    /**
     * Open the document containing the comment and scroll to show it in center.
     * This is used during streaming to show each comment as it's added.
     */
    private async revealCommentInDocument(thread: vscode.CommentThread): Promise<void> {
        try {
            // Open the document (works with virtual URIs)
            const doc = await vscode.workspace.openTextDocument(thread.uri)

            // Show the document and scroll to the comment
            // Use the start of the range so the comment appears in center (not the code block)
            const commentPosition = thread.range && new vscode.Range(thread.range.start, thread.range.start)
            const editor = await vscode.window.showTextDocument(doc, {
                selection: commentPosition,
                preserveFocus: false,
                preview: true,
            })

            // Reveal with the start position in center so the comment bubble is visible
            if (commentPosition) editor.revealRange(commentPosition, vscode.TextEditorRevealType.InCenter)
        } catch (error) {
            // Ignore errors - this is not critical
            Logger.error("[VscodeCommentReviewController] Error revealing comment:", error)
        }
    }

    /**
     * Append text to the currently streaming comment
     */
    appendToStreamingComment(chunk: string): void {
        if (!this.streamingThread) {
            return
        }

        this.streamingContent += chunk

        // Update the comment body - reassigning comments triggers VS Code to refresh the UI
        const commentObj: vscode.Comment = {
            body: new vscode.MarkdownString(this.streamingContent || "_Thinking..._"),
            mode: vscode.CommentMode.Preview,
            author: {
                name: "Dline",
                iconPath: dlineAvatarUri(),
            },
        }
        // Create a new array to ensure VS Code detects the change
        this.streamingThread.comments = [...[commentObj]]
    }

    /**
     * End the current streaming comment
     */
    endStreamingComment(): void {
        if (!this.streamingThread) {
            return
        }

        // Finalize with trimmed content
        const finalContent = this.streamingContent.trim() || "_No comment generated_"
        const commentObj: vscode.Comment = {
            body: new vscode.MarkdownString(finalContent),
            mode: vscode.CommentMode.Preview,
            author: {
                name: "Dline",
                iconPath: dlineAvatarUri(),
            },
        }
        this.streamingThread.comments = [commentObj]

        // Clear streaming state
        this.streamingThread = null
        this.streamingContent = ""
    }

    /**
     * Add multiple review comments at once
     */
    addReviewComments(comments: ReviewComment[]): void {
        comments.forEach((comment) => this.addReviewComment(comment))
    }

    /**
     * Clear all review comments
     */
    clearAllComments(): void {
        for (const thread of this.threads.values()) {
            this.threadFilePaths.delete(thread)
            thread.dispose()
        }
        this.threads.clear()
    }

    /**
     * Clear comments for a specific file
     */
    clearCommentsForFile(filePath: string): void {
        const keysToRemove: string[] = []
        for (const [key, thread] of this.threads.entries()) {
            if (key.startsWith(`${filePath}:`)) {
                this.threadFilePaths.delete(thread)
                thread.dispose()
                keysToRemove.push(key)
            }
        }
        for (const key of keysToRemove) {
            this.threads.delete(key)
        }
    }

    /**
     * Get the number of active comment threads
     */
    getThreadCount(): number {
        return this.threads.size
    }

    /**
     * Handle a reply from the user
     */
    private async handleReply(reply: vscode.CommentReply): Promise<void> {
        const thread = reply.thread
        const replyText = reply.text

        // Add user's reply to the thread immediately
        const userComment: vscode.Comment = {
            body: new vscode.MarkdownString(replyText),
            mode: vscode.CommentMode.Preview,
            author: {
                name: "You",
            },
        }
        thread.comments = [...thread.comments, userComment]

        // If we have a callback, get AI response
        if (this.onReplyCallback && thread.range) {
            // Use stored absolute path (virtual URIs don't contain the full path)
            const filePath = this.threadFilePaths.get(thread) || thread.uri.fsPath
            const startLine = thread.range.start.line
            const endLine = thread.range.end.line

            // Collect existing comments for context (exclude the user's reply we just added)
            const existingComments = thread.comments.slice(0, -1).map((c) => {
                const author = c.author.name
                const body = typeof c.body === "string" ? c.body : c.body.value
                return `${author}: ${body}`
            })

            // Add an empty streaming comment that will be updated as chunks arrive
            let streamingContent = ""
            const updateStreamingComment = (content: string) => {
                const streamingComment: vscode.Comment = {
                    body: new vscode.MarkdownString(content || "_Thinking..._"),
                    mode: vscode.CommentMode.Preview,
                    author: {
                        name: "Dline",
                        iconPath: dlineAvatarUri(),
                    },
                }
                thread.comments = [...thread.comments.slice(0, -1), streamingComment]
            }

            // Add initial thinking placeholder
            const thinkingComment: vscode.Comment = {
                body: new vscode.MarkdownString("_Thinking..._"),
                mode: vscode.CommentMode.Preview,
                author: {
                    name: "Dline",
                    iconPath: dlineAvatarUri(),
                },
            }
            thread.comments = [...thread.comments, thinkingComment]

            // Fire off the AI request with streaming callback
            this.onReplyCallback(filePath, startLine, endLine, replyText, existingComments, (chunk) => {
                // Append chunk and update the comment
                streamingContent += chunk
                updateStreamingComment(streamingContent)
            })
                .then(() => {
                    // Ensure final content is displayed
                    if (streamingContent) {
                        updateStreamingComment(streamingContent)
                    }
                })
                .catch((error) => {
                    // Show error
                    const errorComment: vscode.Comment = {
                        body: new vscode.MarkdownString(
                            `_Error getting response: ${error instanceof Error ? error.message : "Unknown error"}_`,
                        ),
                        mode: vscode.CommentMode.Preview,
                        author: {
                            name: "Dline",
                            iconPath: dlineAvatarUri(),
                        },
                    }
                    thread.comments = [...thread.comments.slice(0, -1), errorComment]
                })
        }
    }

    /**
     * Handle adding the thread conversation to Cline's main chat
     */
    private async handleAddToChat(thread: vscode.CommentThread): Promise<void> {
        const filePath = this.threadFilePaths.get(thread) || thread.uri.fsPath
        const location = thread.range ? ` (lines ${thread.range.start.line + 1}-${thread.range.end.line + 1})` : ""

        // Collect all comments from the thread
        const conversation = thread.comments
            .map((c) => {
                const author = c.author.name === "You" ? "User" : c.author.name
                const body = typeof c.body === "string" ? c.body : c.body.value
                return `**${author}:** ${body}`
            })
            .join("\n\n")

        // Format the context message
        const contextMessage = `The following is a conversation from a code review comment on \`${filePath}\`${location}. The user would like to continue this discussion with you:

---

${conversation}

---

Please continue helping the user with their question about this code.`

        const ctrl = WebviewProvider.getInstance()?.controller
        if (ctrl) await sendAddToInputEvent(ctrl, contextMessage)
    }

    private getThreadKey(filePath: string, startLine: number, endLine: number): string {
        return `${filePath}:${startLine}:${endLine}`
    }

    /**
     * Close all tabs that use the cline-diff URI scheme (both diff views and regular text documents)
     */
    async closeDiffViews(): Promise<void> {
        const tabs = vscode.window.tabGroups.all
            .flatMap((tg) => tg.tabs)
            .filter((tab) => {
                // Check for diff view tabs
                if (tab.input instanceof vscode.TabInputTextDiff && tab.input?.original?.scheme === DIFF_VIEW_URI_SCHEME) {
                    return true
                }
                // Check for regular text document tabs with cline-diff scheme (opened during comment reveal)
                if (tab.input instanceof vscode.TabInputText && tab.input?.uri?.scheme === DIFF_VIEW_URI_SCHEME) {
                    return true
                }
                return false
            })
        for (const tab of tabs) {
            try {
                await vscode.window.tabGroups.close(tab)
            } catch (error) {
                // Tab might already be closed
                Logger.warn("Failed to close diff tab:", error)
            }
        }
    }

    dispose(): void {
        this.clearAllComments()
        this.commentController.dispose()
        for (const disposable of this.disposables) {
            disposable.dispose()
        }
    }
}

// Singleton instance for the extension
let instance: VscodeCommentReviewController | undefined

/**
 * Get or create the VscodeCommentReviewController singleton
 */
export function getVscodeCommentReviewController(): VscodeCommentReviewController {
    if (!instance) {
        instance = new VscodeCommentReviewController()
    }
    return instance
}

/**
 * Dispose the VscodeCommentReviewController singleton
 */
export function disposeVscodeCommentReviewController(): void {
    if (instance) {
        instance.dispose()
        instance = undefined
    }
}

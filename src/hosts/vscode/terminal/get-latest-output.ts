import { readTextFromClipboard, writeTextToClipboard } from "@utils/env"
import * as vscode from "vscode"

let terminalCaptureTail: Promise<void> = Promise.resolve()

/**
 * Gets the contents of the active terminal
 * @returns The terminal contents as a string
 */
export function getLatestTerminalOutput(): Promise<string> {
    const terminal = vscode.window.activeTerminal
    if (!terminal) return Promise.resolve("")
    const capture = terminalCaptureTail.then(() => captureLatestTerminalOutput(terminal))
    terminalCaptureTail = capture.then(
        () => undefined,
        () => undefined,
    )
    return capture
}

async function captureLatestTerminalOutput(terminal: vscode.Terminal): Promise<string> {
    if (vscode.window.activeTerminal !== terminal) return ""

    // Store original clipboard content to restore later
    const originalClipboard = await readTextFromClipboard()
    let capturedClipboard: string | undefined

    try {
        if (vscode.window.activeTerminal !== terminal) return ""
        await vscode.commands.executeCommand("workbench.action.terminal.selectAll")
        await vscode.commands.executeCommand("workbench.action.terminal.copySelection")
        await vscode.commands.executeCommand("workbench.action.terminal.clearSelection")
        capturedClipboard = await readTextFromClipboard()
        if (vscode.window.activeTerminal !== terminal) return ""
        let terminalContents = capturedClipboard.trim()

        // Check if there's actually a terminal open
        if (terminalContents === originalClipboard) {
            return ""
        }

        // Clean up command separation
        const lines = terminalContents.split("\n")
        const lastLine = lines.pop()?.trim()
        if (lastLine) {
            let i = lines.length - 1
            while (i >= 0 && !lines[i].trim().startsWith(lastLine)) {
                i--
            }
            const currentCommandLines = lines.slice(Math.max(i, 0))
            terminalContents = currentCommandLines.join("\n")
        }

        return terminalContents
    } finally {
        // Do not overwrite content the user copied while capture was in flight.
        if (capturedClipboard !== undefined && (await readTextFromClipboard()) === capturedClipboard) {
            await writeTextToClipboard(originalClipboard)
        }
    }
}

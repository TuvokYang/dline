import * as vscode from "vscode"
import { TerminalRegistry } from "@/hosts/vscode/terminal/VscodeTerminalRegistry"
import type { OpenTerminalRequest, OpenTerminalResponse } from "@/shared/proto/dline/host"

export async function openTerminalPanel(request: OpenTerminalRequest): Promise<OpenTerminalResponse> {
    if (request.taskId !== undefined || request.terminalId !== undefined) {
        if (!request.taskId || request.terminalId === undefined) return { shown: false }
        const target = TerminalRegistry.getTerminal(request.terminalId)
        if (!target || target.taskId !== request.taskId) return { shown: false }
        target.terminal.show(true)
        return { shown: true }
    }
    await vscode.commands.executeCommand("workbench.action.terminal.focus")
    return { shown: true }
}

export function terminalName(taskId?: string): string {
    return taskId ? `Dline ${taskId}` : "Dline"
}

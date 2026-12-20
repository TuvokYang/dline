import { win32 } from "node:path"

// A line editor can persist a line before evaluating it. Never include a startup
// script, a working directory or the user's command in this first submission.
const POWERSHELL_HISTORY = [
    "& {",
    "$option = Get-Command Set-PSReadLineOption -ListImported -ErrorAction Ignore;",
    "if ($option) {",
    "if ($option.Parameters['HistorySaveStyle']) { & $option -HistorySaveStyle SaveNothing -ErrorAction Continue };",
    "if ($option.Parameters['AddToHistoryHandler']) { & $option -AddToHistoryHandler { param($line) $false } -ErrorAction Continue }",
    "} }",
].join(" ")

// VS Code's Bash hook pairs executions by the full history line. Disabling history leaves it
// reporting the setup command, while BASH_COMMAND reports only part of a compound command.
// Clear the in-memory line before the prompt hook re-arms DEBUG. A command after that hook
// would trigger pre-execution for the previous line. Preserve the status the hook must report.
const BASH_HISTORY = [
    "if export HISTFILE=/dev/null && [[ ${__vsc_history_verify-} == [01] ]]; then",
    "unset HISTCONTROL HISTIGNORE HISTTIMEFORMAT; HISTSIZE=1; __vsc_history_verify=1;",
    '__dline_clear() { local last=$?; builtin history -c; return "$last"; };',
    'PROMPT_COMMAND="__dline_clear; ${PROMPT_COMMAND-}"; set -o history;',
    "else set +o history; fi",
].join(" ")

interface HistorySetup {
    readonly environment?: Record<string, string>
    readonly interactiveCommand?: string
}

/** Redirect only the launched shell. A profile may reset HISTFILE before the first prompt. */
export function historySetup(shellPath: string, wslEnv: string | null | undefined = process.env.WSLENV): HistorySetup {
    const executable = win32.basename(shellPath).toLowerCase()
    switch (executable.replace(/\.exe$/, "")) {
        case "powershell":
        case "pwsh":
            return { interactiveCommand: POWERSHELL_HISTORY }
        case "bash":
            return {
                environment: { HISTFILE: "/dev/null" },
                interactiveCommand: BASH_HISTORY,
            }
        case "zsh":
            return {
                environment: { HISTFILE: "/dev/null" },
                interactiveCommand: "unset HISTFILE && SAVEHIST=0; unsetopt SHARE_HISTORY INC_APPEND_HISTORY APPEND_HISTORY",
            }
        case "dash":
        case "sh":
            return { environment: { HISTFILE: "/dev/null" } }
        case "fish":
            return { environment: { fish_history: "" } }
        case "wsl": {
            // wsl.exe starts the distro's default shell, not necessarily Bash. Pass
            // a Linux path through unchanged and preserve unrelated bridge entries.
            const bridge = (wslEnv ?? "").split(":").filter((name) => name && !/^HISTFILE(?:\/|$)/i.test(name))
            return { environment: { HISTFILE: "/dev/null", WSLENV: [...bridge, "HISTFILE/u"].join(":") } }
        }
        default:
            return {}
    }
}

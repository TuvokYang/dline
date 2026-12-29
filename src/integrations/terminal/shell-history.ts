import { win32 } from "node:path"

// A line editor can persist a line before evaluating it. Never include a startup
// script, a working directory or the user's command in this first submission.
const POWERSHELL_HISTORY = [
    "& {",
    "$option = Get-Command Set-PSReadLineOption -ErrorAction Ignore;",
    "if ($option) {",
    "if ($option.Parameters['HistorySaveStyle']) { & $option -HistorySaveStyle SaveNothing -ErrorAction Stop }",
    "} }",
].join(" ")

// VS Code pairs Bash executions using the full in-memory history line. Keep session
// history enabled while preventing both profile hooks and shell exit from saving it.
const BASH_HISTORY = [
    "if export HISTFILE=/dev/null && [[ $HISTFILE == /dev/null ]]; then",
    "unset HISTCONTROL HISTIGNORE HISTTIMEFORMAT;",
    "if ! [[ ${HISTSIZE-} =~ ^[0-9]+$ ]] || (( HISTSIZE < 1000 )); then HISTSIZE=1000; fi;",
    "set -o history; else false; fi",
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
                interactiveCommand:
                    "unset HISTFILE; SAVEHIST=0; (( HISTSIZE < 1000 )) && HISTSIZE=1000; unsetopt SHARE_HISTORY INC_APPEND_HISTORY APPEND_HISTORY",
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

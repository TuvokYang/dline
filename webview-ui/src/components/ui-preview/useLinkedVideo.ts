import { VIDEO_ROUTE, type VideoCommand, type VideoReply, type VideoResult } from "@shared/ui-preview"
import { useEffect, useState } from "react"
import { PLATFORM_CONFIG, PlatformType } from "@/config/platform.config"

const OPEN_TIMEOUT = 15_000
const localVideo = new RegExp(`^http://127\\.0\\.0\\.1:[1-9]\\d{0,4}${VIDEO_ROUTE}[a-f0-9]{64}$`)

function checkedResult(result: VideoResult): VideoResult {
    if (!result || typeof result !== "object") return { error: "failed" }
    if ("url" in result && (result.format === "mp4" || result.format === "webm")) {
        if (typeof result.url === "string" && localVideo.test(result.url)) return result
    } else if ("error" in result) {
        if (["path_missing", "path_denied", "file_too_large", "unsupported", "failed"].includes(result.error)) return result
    }
    return { error: "failed" }
}

/** The caller keys this component by opening and revision. Never keep this URL in persisted Webview state. */
export function useLinkedVideo(taskId: string, taskInstanceId: string, previewId: string, versionId: string) {
    const [result, setResult] = useState<VideoResult>()
    useEffect(() => {
        if (!taskInstanceId || PLATFORM_CONFIG.type !== PlatformType.VSCODE) {
            setResult({ error: "failed" })
            return
        }
        const requestId = crypto.randomUUID()
        const send = (command: VideoCommand) => PLATFORM_CONFIG.postMessage(command)
        const timer = window.setTimeout(() => {
            release()
            setResult({ error: "failed" })
        }, OPEN_TIMEOUT)
        function receive({ source, data }: MessageEvent<VideoReply>) {
            if (data?.type !== "dlineVideo" || data.requestId !== requestId) return
            // Host bridges may dispatch directly or relay through the enclosing frame.
            if (source && window.parent && source !== window.parent) return
            window.clearTimeout(timer)
            const next = checkedResult(data.result)
            if ("error" in next) release()
            setResult(next)
        }
        let released = false
        function release() {
            if (released) return
            released = true
            window.clearTimeout(timer)
            window.removeEventListener("message", receive)
            send({ type: "dlineReleaseVideo", requestId })
        }
        window.addEventListener("message", receive)
        send({ type: "dlineOpenVideo", requestId, taskId, taskInstanceId, previewId, versionId })
        return release
    }, [taskId, taskInstanceId, previewId, versionId])
    return result
}

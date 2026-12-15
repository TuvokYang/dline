import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { channelPath } from "./bus-channel.mjs"

const DEFAULT_STALE_SECONDS = 20

function processExists(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false
    try {
        process.kill(pid, 0)
        return true
    } catch (error) {
        return error.code === "EPERM"
    }
}

/** Only the daemon writes this heartbeat. A foreground wait has its own PID and marker. */
export async function listenerStatus(busDir, role, staleSeconds = DEFAULT_STALE_SECONDS) {
    channelPath(busDir, role)
    let status
    try {
        status = JSON.parse(await readFile(join(busDir, "stream", `${role}.status.json`), "utf8"))
    } catch (error) {
        return { label: error.code === "ENOENT" ? "never started" : "status file unreadable" }
    }
    if (status?.role !== role || !Number.isSafeInteger(status.pid) || status.pid <= 0) {
        return { label: "invalid listener identity" }
    }
    const ageMs = Date.now() - Date.parse(status.updatedAt)
    const result = { status, age: Math.round(ageMs / 1000) }
    if (status.state === "stopped") return { ...result, label: "stopped" }
    if (!processExists(status.pid)) return { ...result, label: "dead" }
    if (status.state !== "running") return { ...result, label: "starting" }
    // Daemons started before the mode field was introduced remain valid until shutdown.
    if (status.resident === false) return { ...result, label: "non-resident" }
    const fresh = ageMs >= 0 && ageMs <= staleSeconds * 1000
    return { ...result, label: fresh ? "listening" : "stale" }
}

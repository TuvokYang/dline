// The worker owns one native session. Only the host supplies paths and presentation data.
const { parentPort, workerData } = require("node:worker_threads")
const notifier = require(workerData.binary)
const active = new Set()

function retire(tag) {
    if (!active.delete(tag)) return
    notifier.withdraw(tag)
}

function close() {
    active.clear()
    notifier.dispose()
    parentPort.close()
}

notifier.open(workerData.icon, (event) => {
    if (!active.has(event.tag)) return
    parentPort.postMessage(event)
    retire(event.tag)
})
parentPort.once("close", () => notifier.dispose())
parentPort.on("message", (message) => {
    const { kind, tag } = message
    if (kind === "shutdown") return close()
    if (kind === "withdraw") return retire(tag)
    if (kind !== "show" || active.has(tag)) throw new Error("Invalid notification command")
    if (message.deadline <= Date.now()) {
        parentPort.postMessage({ kind: "withdrawn", tag })
        return
    }
    active.add(tag)
    try {
        notifier.show(message)
    } catch (error) {
        active.delete(tag)
        // Do not forward arbitrary error messages or request payloads to the host.
        const stage = error.stage === "identity" || error.stage === "input" ? error.stage : "display"
        const code = Number.isInteger(error.code) ? error.code : -1
        parentPort.postMessage({ kind: "failed", tag, stage, code })
        return
    }
    parentPort.postMessage({ kind: "submitted", tag })
})
parentPort.postMessage({ kind: "ready" })

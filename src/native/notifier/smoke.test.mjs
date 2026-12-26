import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { once } from "node:events"
import { statSync } from "node:fs"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import test from "node:test"
import { Worker } from "node:worker_threads"

const file = resolve(import.meta.dirname, `../../../dist/notifier/${process.platform}-${process.arch}/notifier.node`)

test("loads the host binary and closes an idle session without contacting a notification service", () => {
    const notifier = createRequire(import.meta.url)(file)
    const events = []
    const open = () => notifier.open("", (event) => events.push(event))
    open()
    try {
        assert.throws(open, /initialization/)
        // Rejected at the input boundary, before platform display or registration.
        assert.throws(() => notifier.show({ tag: "0123456789abcdef", deadline: 1 }), {
            message: /submission failed/,
            stage: "input",
            operation: "deadline",
        })
        assert.throws(() => notifier.show({ tag: "invalid", deadline: 1 }), { stage: "input", operation: "tag" })
        notifier.withdraw("0123456789abcdef")
    } finally {
        notifier.dispose()
    }
    notifier.dispose()
    assert.throws(() => notifier.show({}), /unavailable/)
    assert.deepEqual(events, [])
})

if (process.platform === "win32") {
    test("rebuilds the packaged addon while a host still has the previous image loaded", () => {
        const loaded = createRequire(import.meta.url)(file)
        const previous = statSync(file, { bigint: true }).ino
        execFileSync(process.execPath, [resolve(import.meta.dirname, "build.mjs")], { stdio: "inherit" })
        // A skipped build or an in-place overwrite is not a replacement.
        assert.notEqual(statSync(file, { bigint: true }).ino, previous)
        loaded.open("", () => {})
        loaded.dispose()
        execFileSync(process.execPath, ["-e", "require(process.argv[1]).dispose()", file], { stdio: "inherit" })
    })

    test("checks WinRT subscriptions in memory and reports XML errors without exposing the payload", () => {
        const notifier = createRequire(import.meta.url)(file)
        const events = []
        const payload = {
            tag: "0123456789abcdef",
            deadline: Date.now() + 60_000,
            basic: false,
            xml: '<toast launch="focus"><visual><binding template="ToastGeneric"><text>Sample</text></binding></visual></toast>',
        }
        notifier.open("", (event) => events.push(event))
        try {
            assert.throws(
                () => notifier.check({ ...payload, xml: "<private-data>" }),
                (error) => {
                    assert.equal(error.stage, "display")
                    assert.equal(error.operation, "LoadXml")
                    assert.ok(Number.isInteger(error.code) && error.code < -1)
                    assert.doesNotMatch(error.message, /private-data/)
                    return true
                },
            )
            notifier.check(payload)
            assert.deepEqual(events, [])
        } finally {
            notifier.dispose()
        }
    })
}

test("worker loads the real module and retires an expired tag without displaying it", { timeout: 10000 }, async () => {
    const worker = new Worker(new URL("./worker.cjs", import.meta.url), { workerData: { binary: file, icon: "" } })
    try {
        assert.deepEqual(await once(worker, "message"), [{ kind: "ready" }])
        const tag = "0123456789abcdef"
        worker.postMessage({ kind: "show", tag, deadline: 1 })
        assert.deepEqual(await once(worker, "message"), [{ kind: "withdrawn", tag }])
        // A deadline above the maximum is rejected by the addon, not by the worker.
        worker.postMessage({ kind: "show", tag, deadline: Date.now() + 3_600_000, body: "private-data" })
        assert.deepEqual(await once(worker, "message"), [{ kind: "failed", tag, stage: "input", code: -1 }])
        const exited = once(worker, "exit")
        worker.postMessage({ kind: "shutdown" })
        assert.deepEqual(await exited, [0])
    } finally {
        await worker.terminate()
    }
})

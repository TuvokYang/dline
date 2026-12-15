import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { readChannel } from "./bus-channel.mjs"
import { listenerStatus } from "./bus-listener.mjs"
import { tickWait } from "./bus-protocol.mjs"

/** Run an existing CLI wait scenario alongside its own real resident listener. */
export async function withListener(bus, role, scenario) {
    const daemon = fileURLToPath(new URL("bus-daemon.mjs", import.meta.url))
    const child = spawn(process.execPath, [daemon, "--bus", bus, "--as", role, "--interval", "100"], {
        stdio: ["ignore", "ignore", "inherit"],
        timeout: 30_000,
    })
    const closed = once(child, "close")
    try {
        const deadline = Date.now() + 5_000
        while (Date.now() < deadline && child.exitCode === null) {
            const { label, status } = await listenerStatus(bus, role)
            if (label === "listening" && status.pid === child.pid) return await scenario()
            await delay(50)
        }
        throw new Error(`${role} listener did not start`)
    } finally {
        if (child.exitCode === null) await writeFile(join(bus, "stream", `${role}.stop`), "", "utf8")
        await closed
    }
}

export async function checkProtocol(root, script) {
    const bus = join(root, "typed", "bus")
    function cli(args, expected = 0, program = script) {
        const child = spawnSync(process.execPath, [program, "--bus", bus, ...args], { encoding: "utf8", timeout: 10_000 })
        assert.equal(child.status, expected, `${args.join(" ")}\n${child.stdout}${child.stderr}`)
        return child.stdout
    }
    const role = "domain"
    const scope = ["--item", "port", "--rev", "1"]
    const domain = ["--as", role, ...scope]
    const owner = ["--to", role, ...scope]
    const journal = async () => (await readChannel(bus, role)).messages
    const tail = async () => (await journal()).at(-1).seq
    const drain = (target) => cli(["--as", target, "--once"], 0, join(dirname(script), "bus-daemon.mjs"))

    cli(["assign", ...owner, "--body", "implement port"])
    cli(["request-authorization", ...domain, "--body", "may I change the adapter?"])
    const permission = String(await tail())
    cli(["request-review", ...domain, "--body", "review the proposed signature"])
    const review = String(await tail())
    cli(["allow-work", ...owner, "--reply-to", review, "--body", "wrong type"], 2)
    cli(["accept-review", ...owner, "--reply-to", permission, "--body", "wrong type"], 2)
    cli(["deny-work", ...owner, "--reply-to", permission], 2)
    const wait = ["probe", "--as", role, "--after", review, "--reply-to", permission, "--reason", "adapter decision"]
    cli(wait, 3)
    cli(wait, 3)
    const notices = (await journal()).filter((message) => message.kind === "waiting")
    assert.equal(notices.length, 1)
    const since = Date.parse(notices[0].at)
    drain("coordinator")
    assert.match(cli(["current", "--as", "coordinator"]), /adapter decision/)
    cli(["accept-review", ...owner, "--reply-to", review, "--body", "signature fits"])
    cli(["answer", ...owner, "--body", "background context"])
    cli(wait, 3)
    cli(["render", "--channel", role])
    const tick = async (ms) => tickWait(bus, role, await journal(), since + ms)
    assert.equal(await tick(599_999), undefined)
    const emitted = await Promise.all([tick(600_000), tick(600_000)])
    assert.equal(emitted.filter(Boolean).length, 1)
    assert.equal(await tick(1_199_999), undefined)
    assert.equal((await tick(1_200_000)).to, role)
    drain(role)
    drain(role)
    assert.equal((cli(["current", "--as", role]).match(/Still waiting since/g) ?? []).length, 2)
    cli(["deny-work", ...owner, "--reply-to", permission, "--body", "keep existing adapter"])
    cli(["allow-work", ...owner, "--reply-to", permission, "--body", "contradictory decision"], 2)
    assert.match(cli(wait), /keep existing adapter/)
    assert.equal(await tick(1_800_000), undefined)
    assert.doesNotMatch(cli(["waiting", "--pending"]), /adapter decision/)
    const questionScope = ["--item", "port", "--rev", "1"]
    cli(["ask", ...domain, "--body", "which interface?"])
    const question = String(await tail())
    await withListener(bus, role, async () => {
        const child = spawn(
            process.execPath,
            [script, "--bus", bus, "wait", "--as", role, "--after", question, "--timeout", "1", "--reason", "interface name"],
            { timeout: 10_000 },
        )
        const closed = once(child, "close")
        let stdout = ""
        child.stdout.on("data", (chunk) => {
            stdout += chunk
        })
        try {
            await once(child.stdout, "data")
            cli(["assign", "--to", role, ...questionScope, "--body", "unrelated update"])
            const questionWait = (await journal()).at(-2)
            await tickWait(bus, role, await journal(), Date.parse(questionWait.at) + 600_000)
            await delay(2200)
            assert.match(stdout, /Still waiting/)
            assert.equal(child.exitCode, null)
            cli(["answer", ...owner, "--reply-to", question, "--body", "use PortV2"])
            assert.equal((await closed)[0], 0)
            assert.match(stdout, /use PortV2/)
        } finally {
            if (child.exitCode === null) child.kill()
        }
    })
    assert.match(cli(["status", "--channel", role]), /port rev 1 — domain owes next/)
    cli(["release", ...owner])
    cli(["release", "--to", role])
    cli(["may-finish", "--as", role], 4)
    cli(["probe", "--as", role, "--after", String(await tail()), "--reason", "next assignment"], 3)
    cli(["unwait", "--as", role])
    assert.equal(await tick(2_400_000), undefined)
    cli(["probe", "--as", role, "--after", String(await tail()), "--reason", "stand down"], 3)
    cli(["dismiss", "--to", role])
    assert.equal(await tick(3_000_000), undefined)
    cli(["may-finish", "--as", role])
    cli(["render", "--channel", role])
    cli(["ask", "--as", "peer", "--body", "another channel"])
    const delivered = []
    for (let i = 0; i < 12; i++) {
        const text = cli(["probe", "--as", "coordinator", "--reason", "collect domain messages"])
        delivered.push(text)
        if (text.includes("another channel")) break
    }
    assert(delivered.some((text) => text.includes("adapter decision")))
    assert(delivered.some((text) => text.includes("another channel")))
}

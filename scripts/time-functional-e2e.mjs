import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { acquireDistLock, SHARED_MODE } from "./dist-lock.mjs"

const root = fileURLToPath(new URL("../", import.meta.url))
const require = createRequire(import.meta.url)
const cli = require.resolve("@playwright/test/cli")
const folders = ["profiles", "tasks", "capabilities", "api", "context", "chat"]
const maxConcurrent = 4
const output = join(root, "tmp", "test-result")
const reporter = "./src/test/e2e/utils/functional-timing-reporter.ts"

function parseTarget(target) {
    const [folder, file, ...rest] = target.split("/")
    if (!folders.includes(folder) || rest.length || (file !== undefined && !/^[\w-]+\.test\.ts$/.test(file))) {
        throw new Error(`Invalid Functional target: ${target}; use a directory or directory/file.test.ts`)
    }
    const selector = String.raw`functional[\\/]${folder}[\\/]` + (file ? `${file.replaceAll(".", "\\.")}$` : "")
    return { folder, target, selector }
}

function readStats(file) {
    try {
        const { stats, errors } = JSON.parse(readFileSync(file, "utf8"))
        return { stats, suiteErrors: errors.length }
    } catch (error) {
        return { reportError: String(error) }
    }
}

function launch(target, batch, elapsed) {
    const runId = `${batch}-${target.folder}`
    const report = join(output, runId, "functional.json")
    const startedMs = elapsed()
    return new Promise((resolve) => {
        const child = spawn(
            process.execPath,
            [
                cli,
                "test",
                "-c",
                "playwright.functional.config.ts",
                "--project",
                "functional e2e tests",
                "--workers=1",
                "--retries=0",
                `--reporter=list,json,${reporter}`,
                target.selector,
            ],
            {
                cwd: root,
                env: { ...process.env, DLINE_E2E_RUN_ID: runId, PLAYWRIGHT_JSON_OUTPUT_FILE: report },
                stdio: "inherit",
            },
        )
        let spawnError
        child.once("error", (error) => {
            spawnError = String(error)
        })
        child.once("close", (status, signal) => {
            resolve({ target: target.target, runId, startedMs, closedMs: elapsed(), status, signal, spawnError })
        })
    })
}

async function run(args) {
    const targets = (args.length ? args : folders).map(parseTarget)
    if (new Set(targets.map(({ folder }) => folder)).size !== targets.length) {
        throw new Error("Select at most one target per Functional directory")
    }
    const batch = `functional-${Date.now()}-${randomUUID().slice(0, 8)}`
    const release = acquireDistLock(SHARED_MODE, batch)
    try {
        const startTime = new Date().toISOString()
        const start = performance.now()
        const elapsed = () => performance.now() - start
        const children = []
        const queue = targets.values()
        await Promise.all(
            Array.from({ length: Math.min(targets.length, maxConcurrent) }, async () => {
                for (const target of queue) children.push(await launch(target, batch, elapsed))
            }),
        )
        const endTime = new Date().toISOString()
        // Capture process closure before reading reports or writing the batch summary.
        const wallMs = Math.max(...children.map(({ closedMs }) => closedMs))
        const reports = children.map((child) => ({ ...child, ...readStats(join(output, child.runId, "functional.json")) }))
        const summary = { batch, startTime, endTime, wallMs, reports }
        const file = join(output, `${batch}-summary.json`)
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, `${JSON.stringify(summary, null, 2)}\n`)
        console.log(`[Functional E2E] ${targets.length} directories in ${(wallMs / 1_000).toFixed(3)}s: ${file}`)
        if (children.some(({ status }) => status !== 0)) process.exitCode = 1
    } finally {
        release()
    }
}

await run(process.argv.slice(2))

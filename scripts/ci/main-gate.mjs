import { execFileSync } from "node:child_process"
import { appendFileSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { assertChannelVersion } from "../release-version-policy.mjs"

const SHA = /^[0-9a-f]{40}$/
const REQUIRED_CHECKS = [
    "TypeScript",
    "Biome",
    "Smoke",
    ...["backend-task", "backend-prompts", "backend-core", "backend", "webview"].map((project) => `Vitest (${project})`),
]

export function assertTagHead({ tag, sha, main, tagged }) {
    const match = /^v(\d+\.\d+\.\d+)$/.exec(tag ?? "")
    if (!match || !SHA.test(sha ?? "")) throw new Error("An exact production tag and full commit SHA are required.")
    assertChannelVersion("production", match[1])
    if (sha !== main || sha !== tagged)
        throw new Error("The production tag and current main head must equal the validated commit.")
}

export function assertMainChecks(jobs) {
    for (const check of REQUIRED_CHECKS) {
        const matches = jobs.filter((job) => job.name === check || job.name.endsWith(`/ ${check}`))
        if (matches.length !== 1 || matches[0].conclusion !== "success")
            throw new Error(`Main check '${check}' must have exactly one successful result.`)
    }
}

/** Revalidate the checkout and both live refs before admitting checks or packages. */
export function verifyProduction(env, stage, { version, head, request }) {
    const { GITHUB_REPOSITORY: repository, GITHUB_REF_NAME: tag, GITHUB_SHA: sha } = env
    if (
        !/^[\w.-]+\/[\w.-]+$/.test(repository ?? "") ||
        env.GITHUB_EVENT_NAME !== "push" ||
        env.GITHUB_REF !== `refs/tags/${tag}` ||
        !["tag", "checks"].includes(stage)
    )
        throw new Error("Production validation requires this repository's exact tag push.")
    if (tag !== `v${version}` || head !== sha) throw new Error("Checkout or package version differs from the tag push.")
    assertTagHead({
        tag,
        sha,
        main: request(repository, "git/ref/heads/main")[0].object.sha,
        tagged: request(repository, `commits/${encodeURIComponent(tag)}`)[0].sha,
    })
    if (stage === "checks") {
        const { GITHUB_RUN_ID: id, GITHUB_RUN_ATTEMPT: attempt } = env
        if (!/^[1-9]\d*$/.test(id) || !/^[1-9]\d*$/.test(attempt)) throw new Error("Invalid tag test run identity.")
        const pages = request(repository, `actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`)
        assertMainChecks(pages.flatMap((page) => page.jobs))
    }
    return { tag, version, sha }
}

function github(repository, endpoint) {
    return JSON.parse(
        execFileSync("gh", ["api", "--paginate", "--slurp", `repos/${repository}/${endpoint}`], {
            encoding: "utf8",
            timeout: 30_000,
            maxBuffer: 32 * 1024 * 1024,
            stdio: ["ignore", "pipe", "inherit"],
        }),
    )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    try {
        const { tag, version, sha } = verifyProduction(process.env, process.argv[2], {
            version: JSON.parse(readFileSync("package.json", "utf8")).version,
            head: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
            request: github,
        })
        appendFileSync(process.env.GITHUB_OUTPUT, `tag=${tag}\nversion=${version}\ncommit_sha=${sha}\n`)
        console.log(`Verified ${process.argv[2]} for ${tag} at ${sha}.`)
    } catch (error) {
        console.error(error.message)
        process.exitCode = 1
    }
}

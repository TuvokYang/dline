import assert from "node:assert/strict"
import test from "node:test"
import { assertMainChecks, assertTagHead, verifyProduction } from "./main-gate.mjs"

const sha = "a".repeat(40)
const env = {
    GITHUB_REPOSITORY: "example/project",
    GITHUB_EVENT_NAME: "push",
    GITHUB_REF_NAME: "v2.4.0",
    GITHUB_REF: "refs/tags/v2.4.0",
    GITHUB_SHA: sha,
    GITHUB_RUN_ID: "10",
    GITHUB_RUN_ATTEMPT: "2",
}
const jobs = [
    "TypeScript",
    "Biome",
    "Smoke",
    ...["backend-task", "backend-prompts", "backend-core", "backend", "webview"].map((project) => `Vitest (${project})`),
].map((name) => ({ name: `Main source checks / ${name}`, conclusion: "success" }))

function fixture({ main = sha, tagged = sha, results = jobs } = {}) {
    const calls = []
    return {
        calls,
        head: sha,
        version: "2.4.0",
        request(repository, endpoint) {
            assert.equal(repository, "example/project")
            calls.push(endpoint)
            if (endpoint === "git/ref/heads/main") return [{ object: { sha: main } }]
            if (endpoint === "commits/v2.4.0") return [{ sha: tagged }]
            if (endpoint === "actions/runs/10/attempts/2/jobs?per_page=100")
                return [{ jobs: results.slice(0, 3) }, { jobs: results.slice(3) }]
            assert.fail(`Unexpected request: ${endpoint}`)
        },
    }
}

test("the tag admits source checks with no branch run, then requires this exact attempt before packaging", () => {
    for (const stage of ["tag", "checks"]) {
        const ports = fixture()
        assert.deepEqual(verifyProduction(env, stage, ports), { tag: "v2.4.0", version: "2.4.0", sha })
        const expected = ["git/ref/heads/main", "commits/v2.4.0"]
        if (stage === "checks") expected.push("actions/runs/10/attempts/2/jobs?per_page=100")
        assert.deepEqual(ports.calls, expected)
    }
})

test("ordinary branches, PRs, mismatched checkouts and versions cannot start production checks", () => {
    for (const invalid of [
        { GITHUB_EVENT_NAME: "pull_request" },
        { GITHUB_REF: "refs/heads/main" },
        { GITHUB_REF: "refs/tags/v2.4.1" },
        { GITHUB_SHA: "b".repeat(40) },
    ])
        assert.throws(() => verifyProduction({ ...env, ...invalid }, "tag", fixture()))
    assert.throws(() => verifyProduction(env, "tag", { ...fixture(), version: "2.4.1" }), /package version/)
})

test("every base check must succeed; skipped, missing and duplicate results are not success", () => {
    assertMainChecks(jobs)
    for (let index = 0; index < jobs.length; index++) {
        assert.throws(() => assertMainChecks(jobs.filter((_, at) => at !== index)), /successful result/)
        assert.throws(
            () => assertMainChecks(jobs.map((job, at) => (at === index ? { ...job, conclusion: "skipped" } : job))),
            /successful result/,
        )
        assert.throws(() => assertMainChecks([...jobs, jobs[index]]), /successful result/)
    }
})

test("tag or main movement blocks both the initial check and packaging", () => {
    for (const stage of ["tag", "checks"]) {
        for (const ref of ["main", "tagged"])
            assert.throws(() => verifyProduction(env, stage, fixture({ [ref]: "b".repeat(40) })), /current main head/)
    }
})

test("invalid attempt identity or incomplete source results cannot admit either package", () => {
    for (const invalid of [{ GITHUB_RUN_ID: "" }, { GITHUB_RUN_ATTEMPT: "0" }])
        assert.throws(() => verifyProduction({ ...env, ...invalid }, "checks", fixture()), /identity/)
    for (const conclusion of ["failure", "cancelled", "skipped", "timed_out", null]) {
        const results = [...jobs.slice(0, -1), { ...jobs.at(-1), conclusion }]
        assert.throws(() => verifyProduction(env, "checks", fixture({ results })), /successful result/)
    }
})

test("API failures propagate instead of dispatching replacement checks", () => {
    const ports = fixture()
    ports.request = () => {
        throw new Error("API unavailable")
    }
    assert.throws(() => verifyProduction(env, "checks", ports), /API unavailable/)
})

test("only a production tag at the current exact main SHA admits production E2E", () => {
    const valid = { tag: "v2.4.0", sha, main: sha, tagged: sha }
    assertTagHead(valid)
    for (const invalid of [
        { tag: "dev-v2.5.0" },
        { tag: "v2.5.0" },
        { tag: "v2.4.0-extra" },
        { main: "b".repeat(40) },
        { tagged: "b".repeat(40) },
        { sha: "short" },
    ])
        assert.throws(() => assertTagHead({ ...valid, ...invalid }))
})

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import yaml from "js-yaml"
import { POLL_MINUTES } from "./production-gate.mjs"
import { hasTestedPackages, isReusedTestRun, resolveTestExecution } from "./workflow-policy.mjs"

const before = "a".repeat(40)
const head = "b".repeat(40)
const main = "c".repeat(40)
const tree = "d".repeat(40)
const repository = "example/project"
const successfulRun = {
    id: 123,
    path: ".github/workflows/test.yml",
    event: "push",
    head_branch: "dev",
    head_sha: before,
    head_repository: { full_name: repository },
    status: "completed",
    conclusion: "success",
}
const packages = (sha = before) => [
    { name: `dline-vsix-${sha}`, expired: false, size_in_bytes: 100 },
    { name: `dline-vscode-marketplace-vsix-${sha}`, expired: false, size_in_bytes: 200 },
]
const push = { event: "push", ref: "refs/heads/dev", sha: head, before, repository }

function fixture({
    current = { tree, parents: [before, main] },
    previous = { tree, parents: [] },
    runs = [successfulRun],
    artifacts = packages(),
} = {}) {
    const requests = []
    return {
        requests,
        readCommit: (sha) => {
            requests.push(["commit", sha])
            return sha === head ? current : previous
        },
        readDevHead: () => before,
        listRuns: (sha) => {
            requests.push(["runs", sha])
            return runs
        },
        listArtifacts: (id) => {
            requests.push(["artifacts", id])
            return artifacts
        },
    }
}

test("a content-preserving dev back-merge reuses the exact previous successful gate", async () => {
    const ports = fixture()
    const result = await resolveTestExecution(push, ports)
    assert.equal(result.run_tests, "false")
    assert.equal(result.reused_run_id, "123")
    assert.deepEqual(ports.requests, [
        ["commit", head],
        ["commit", before],
        ["runs", before],
        ["artifacts", 123],
    ])
})

for (const [name, context] of [
    ["PR", { event: "pull_request", ref: "refs/pull/3/merge" }],
    ["production tag", { ref: "refs/tags/v2.4.0" }],
    ["pre-release tag", { ref: "refs/tags/dev-v2.5.0" }],
    ["manual validation", { event: "workflow_dispatch" }],
    ["missing previous commit", { before: undefined }],
    ["new branch", { before: "0".repeat(40) }],
]) {
    test(`${name} never inherits a dev gate`, async () => {
        const ports = fixture()
        assert.equal((await resolveTestExecution({ ...push, ...context }, ports)).run_tests, "true")
        assert.deepEqual(ports.requests, [])
    })
}

for (const [name, current] of [
    ["ordinary commit", { tree, parents: [before] }],
    ["different first parent", { tree, parents: [main, before] }],
    ["changed merge", { tree: "e".repeat(40), parents: [before, main] }],
]) {
    test(`${name} requires tests`, async () => {
        const ports = fixture({ current })
        assert.equal((await resolveTestExecution(push, ports)).run_tests, "true")
        assert.equal(
            ports.requests.some(([kind]) => kind === "runs"),
            false,
        )
    })
}

for (const [name, overrides] of [
    ["failed", { conclusion: "failure" }],
    ["cancelled", { conclusion: "cancelled" }],
    ["running", { status: "in_progress", conclusion: null }],
    ["fork", { head_repository: { full_name: "other/project" } }],
    ["PR", { event: "pull_request" }],
    ["other workflow", { path: ".github/workflows/other.yml" }],
    ["other commit", { head_sha: main }],
    ["other branch", { head_branch: "feature/work" }],
]) {
    test(`a ${name} run cannot justify skipping`, async () => {
        assert.equal(
            (await resolveTestExecution(push, fixture({ runs: [{ ...successfulRun, ...overrides }] }))).run_tests,
            "true",
        )
    })
}

test("a newer failure or in-progress run cannot be hidden by an older success", async () => {
    for (const latest of [{ conclusion: "failure" }, { status: "in_progress", conclusion: null }]) {
        const runs = [successfulRun, { ...successfulRun, id: 124, ...latest }]
        assert.equal((await resolveTestExecution(push, fixture({ runs }))).run_tests, "true")
    }
})

for (const [name, artifacts] of [
    ["no artifacts", []],
    ["one publisher", packages().slice(0, 1)],
    ["expired package", packages().map((artifact, index) => ({ ...artifact, expired: index === 1 }))],
    ["empty package", packages().map((artifact, index) => ({ ...artifact, size_in_bytes: index === 1 ? 0 : 100 }))],
    ["wrong commit", packages(main)],
]) {
    test(`${name} cannot justify skipping`, async () => {
        assert.equal(hasTestedPackages(artifacts, before), false)
        assert.equal((await resolveTestExecution(push, fixture({ artifacts }))).run_tests, "true")
    })
}

test("failed provenance retrieval fails the gate rather than skipping tests", async () => {
    const ports = fixture()
    ports.listRuns = () => {
        throw new Error("API unavailable")
    }
    await assert.rejects(resolveTestExecution(push, ports), /API unavailable/)
})

test("the dev reuse policy never accepts a main branch ref", async () => {
    const ports = fixture({ current: { tree, parents: [main] } })
    assert.equal((await resolveTestExecution({ ...push, ref: "refs/heads/main", before: main }, ports)).run_tests, "true")
    assert.deepEqual(ports.requests, [])
})

const reuseOnlyJobs = [
    { name: "Resolve test execution", conclusion: "success" },
    { name: "TypeScript", conclusion: "skipped" },
    { name: "Package VSIX", conclusion: "skipped" },
    { name: "E2E", conclusion: "skipped" },
]

test("only a successful reuse-only gate suppresses duplicate Insiders publication", () => {
    assert.equal(isReusedTestRun(reuseOnlyJobs), true)
    assert.equal(
        isReusedTestRun(reuseOnlyJobs.map((job) => (job.name === "TypeScript" ? { ...job, name: "Checks" } : job))),
        true,
    )
    for (const jobs of [
        [],
        reuseOnlyJobs.slice(1),
        reuseOnlyJobs.filter((job) => job.name !== "TypeScript"),
        reuseOnlyJobs.map((job) => ({ ...job, conclusion: "success" })),
        reuseOnlyJobs.map((job) => (job.name === "TypeScript" ? { ...job, conclusion: "failure" } : job)),
        reuseOnlyJobs.map((job) => (job.name === "Resolve test execution" ? { ...job, conclusion: "failure" } : job)),
        [...reuseOnlyJobs, { name: "Vitest", conclusion: "success" }],
    ]) {
        assert.equal(isReusedTestRun(jobs), false)
    }
})

const workflow = (name) => yaml.load(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8"))

test("no branch push or PR starts Main Tests or Publish Production", () => {
    for (const name of ["test-main", "release"]) assert.deepEqual(workflow(name).on, { push: { tags: ["v*"] } })
})

test("dev checks and documentation retain their entrances without targeting main", () => {
    const dev = workflow("test")
    assert.deepEqual(dev.on.push.branches, ["dev"])
    assert.deepEqual(dev.on.pull_request.branches, ["dev"])
    assert.equal(dev.jobs.checks.uses, "./.github/workflows/checks.yml")
    assert.deepEqual(workflow("docs-pages").on.push.branches, ["dev"])
    const docs = workflow("docs-check")
    assert.deepEqual(docs.on.pull_request.branches, ["dev"])
    assert.ok(Object.hasOwn(docs.on, "workflow_dispatch"))
})

test("a verified tag runs every source check in sequence before either publisher packages", () => {
    const main = workflow("test-main")
    assert.equal(main.jobs.checks.needs, "verify-tag")
    assert.equal(main.jobs.checks.uses, workflow("test").jobs.checks.uses)
    assert.equal(main.jobs["verify-checks"].needs, "checks")
    const checks = workflow("checks")
    assert.deepEqual(Object.keys(checks.on), ["workflow_call"])
    const sequence = ["typecheck", "biome", "smoke", "vitest"]
    assert.deepEqual(Object.keys(checks.jobs), sequence)
    for (const [i, id] of sequence.entries()) assert.equal(checks.jobs[id].needs, sequence[i - 1])
    const projects = checks.jobs.vitest.strategy.matrix.include.map(({ project }) => project).sort()
    assert.deepEqual(projects, ["backend", "backend-core", "backend-prompts", "backend-task", "webview"])
    for (const job of [...Object.values(checks.jobs), ...Object.values(main.jobs)]) {
        assert.equal(job.if, undefined)
        assert.equal(job["continue-on-error"], undefined)
    }
    assert.equal(main.jobs.notifier.needs, "verify-checks")
    for (const job of ["package", "package-marketplace"]) {
        assert.deepEqual(main.jobs[job].needs, ["verify-checks", "notifier"])
        assert.equal(main.jobs[job].uses, "./.github/workflows/package.yml")
        assert.equal(main.jobs[job].with.profile, "release")
        assert.equal(main.jobs[job].with.channel, "production")
    }
})

test("publication consumes only the successful tag run's tested packages and evidence", () => {
    const main = workflow("test-main")
    const release = workflow("release")
    assert.deepEqual(Object.keys(release.jobs), ["verify-tests", "publish"])
    assert.deepEqual(main.jobs["functional-e2e"].needs, ["verify-tag", "package", "package-marketplace", "e2e"])
    assert.deepEqual(main.jobs.evidence.needs, ["verify-tag", "package", "package-marketplace", "e2e", "functional-e2e"])
    assert.equal(release.jobs.publish.needs, "verify-tests")
    const downloads = release.jobs["verify-tests"].steps.filter((step) => step.uses?.startsWith("actions/download-artifact@"))
    assert.equal(downloads.length, 3)
    for (const step of downloads) assert.equal(step.with["run-id"], "${{ steps.tests.outputs.tests_run_id }}")
    for (const job of Object.values(release.jobs)) {
        assert.notEqual(job.uses, "./.github/workflows/test-main.yml")
        assert.notEqual(job.uses, "./.github/workflows/package.yml")
        assert.notEqual(job.uses, "./.github/workflows/e2e.yml")
        assert.ok(!job.steps?.some((step) => /playwright test|npm run e2e:bundle/.test(step.run ?? "")))
    }
})

test("both packages keep all Work coverage with four macOS slots and one bounded functional wave", () => {
    const workPath = "./.github/workflows/e2e.yml"
    for (const name of ["test", "test-main"]) {
        const workCalls = Object.entries(workflow(name).jobs).filter(([, job]) => job.uses === workPath)
        assert.deepEqual(
            workCalls.map(([id]) => id),
            ["e2e"],
        )
        const [, work] = workCalls[0]
        assert.ok(work.needs.includes("package") && work.needs.includes("package-marketplace"))
        assert.equal(work.with.artifact_name, "${{ needs.package.outputs.artifact_name }}")
        assert.equal(work.with.artifact_sha256, "${{ needs.package.outputs.sha256 }}")
        assert.equal(work.with.marketplace_artifact_name, "${{ needs.package-marketplace.outputs.artifact_name }}")
        assert.equal(work.with.marketplace_artifact_sha256, "${{ needs.package-marketplace.outputs.sha256 }}")
    }

    const work = workflow("e2e").jobs
    const registries = ["open-vsx", "vscode-marketplace"]
    const daily = work["work-daily"]
    assert.deepEqual(daily.needs, ["smoke-open-vsx", "smoke-marketplace"])
    const smokeJobs = daily.needs.map((id) => work[id])
    assert.deepEqual(
        smokeJobs.map((job) => job.env.SMOKE_REGISTRY),
        registries,
    )
    for (const smoke of smokeJobs) assert.equal(smoke["runs-on"], "ubuntu-latest")
    const { runner, shard } = daily.strategy.matrix
    assert.deepEqual(Object.keys(daily.strategy.matrix).sort(), ["runner", "shard"])
    assert.deepEqual(runner.map((entry) => entry.name).sort(), ["macos", "ubuntu", "windows"])
    assert.equal(runner.find((entry) => entry.name === "macos")["runs-on"], "macos-15-intel")
    assert.equal(daily["runs-on"], "${{ matrix.runner.runs-on }}")
    assert.equal(shard.length, 4)
    assert.equal(new Set(shard.map((entry) => entry.project)).size, 4)
    assert.ok(daily.strategy["max-parallel"] > 0 && daily.strategy["max-parallel"] <= 16)
    const runs = daily.steps.filter((step) => step.uses === "./.github/actions/run-work-e2e")
    assert.deepEqual(
        runs.map((step) => step.with.registry),
        registries,
    )
    assert.notEqual(runs[0].with["run-id"], runs[1].with["run-id"])
    assert.ok(daily["timeout-minutes"] > runs.reduce((total, step) => total + step["timeout-minutes"], 0))

    const functional = workflow("test-main").jobs["functional-e2e"]
    const { folder, registry } = functional.strategy.matrix
    assert.deepEqual([...folder].sort(), ["api", "capabilities", "chat", "context", "profiles", "tasks"])
    assert.deepEqual(registry, registries)
    assert.equal(functional["runs-on"], "ubuntu-latest")
    assert.ok(functional.strategy["max-parallel"] >= folder.length * registry.length)
    assert.ok(functional.strategy["max-parallel"] <= 16)
})

test("the publication watcher outlasts the configured production test stages", () => {
    const main = workflow("test-main").jobs
    const packageJob = workflow("package").jobs["package-release"]
    const work = workflow("e2e").jobs
    const smokeMinutes = Math.max(work["smoke-open-vsx"]["timeout-minutes"], work["smoke-marketplace"]["timeout-minutes"])
    const serialStages = [
        main["verify-tag"],
        ...Object.values(workflow("checks").jobs),
        main["verify-checks"],
        workflow("notifier").jobs.native,
        packageJob,
        work["work-daily"],
        main["functional-e2e"],
        main.evidence,
    ]
    const testMinutes = smokeMinutes + serialStages.reduce((total, job) => total + job["timeout-minutes"], 0)
    assert.ok(POLL_MINUTES > testMinutes)
    assert.ok(workflow("release").jobs["verify-tests"]["timeout-minutes"] > POLL_MINUTES)
})

test("normal successful dev Tests still automatically publish their tested Insiders artifacts", () => {
    const insiders = workflow("publish-insiders")
    assert.deepEqual(Object.keys(insiders.on), ["workflow_run"])
    assert.deepEqual(insiders.on.workflow_run, { workflows: ["Tests"], types: ["completed"] })
    const verify = insiders.jobs["verify-insiders"]
    const condition = verify.if.replace(/\s+/g, " ").trim()
    assert.equal(
        condition,
        "github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event == 'push' && github.event.workflow_run.head_branch == 'dev'",
    )
    const downloads = verify.steps.filter((step) => step.uses?.startsWith("actions/download-artifact@"))
    assert.equal(downloads.length, 2)
    for (const download of downloads) {
        assert.equal(download.with["run-id"], "${{ github.event.workflow_run.id }}")
        assert.equal(download.if, "steps.trigger.outputs.eligible == 'true'")
    }
    for (const job of ["publish-draft", "publish-registries"]) {
        assert.equal(insiders.jobs[job].if, "needs.verify-insiders.outputs.eligible == 'true'")
    }
    const registries = workflow("publish-vsix-registries")
    assert.equal(registries.on.workflow_call.inputs.tests_run_id, undefined)
})

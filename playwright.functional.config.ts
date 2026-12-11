import { defineConfig } from "@playwright/test"
import baseConfig, { PRESSURE_E2E_TAG } from "./playwright.config"
import { FUNCTIONAL_RESPONSE_MS } from "./src/test/e2e/utils/response-timeout"

export const FUNCTIONAL_E2E_MATCH = /(?:^|[\\/])functional[\\/].*\.test\.ts$/

process.env.DLINE_E2E_FAST_RETRIES ??= "true"

const baseReporters = baseConfig.reporter

export default defineConfig({
    ...baseConfig,
    // Parallelism comes from the CI folder matrix, never from inside one job: a functional folder
    // shares one VS Code host, so its files must run in a single worker and in file order. The base
    // config sets `fullyParallel: true`, which would split one file's cases across workers and
    // launch a host per case.
    fullyParallel: false,
    workers: 1,
    testMatch: FUNCTIONAL_E2E_MATCH,
    reporter: [
        ["./src/test/e2e/utils/functional-timing-reporter.ts"],
        ...(Array.isArray(baseReporters) ? baseReporters : [[baseReporters ?? "list"] as [string]]),
    ],
    projects: [
        {
            name: "setup functional environment",
            testMatch: /global\.setup\.ts$/,
            teardown: "teardown functional environment",
        },
        {
            name: "functional e2e tests",
            testMatch: FUNCTIONAL_E2E_MATCH,
            grepInvert: PRESSURE_E2E_TAG,
            retries: 0,
            metadata: { responseTimeoutMs: FUNCTIONAL_RESPONSE_MS, functionalTiming: true },
            expect: { timeout: FUNCTIONAL_RESPONSE_MS, toPass: { timeout: FUNCTIONAL_RESPONSE_MS } },
            use: { actionTimeout: FUNCTIONAL_RESPONSE_MS, navigationTimeout: FUNCTIONAL_RESPONSE_MS },
            dependencies: ["setup functional environment"],
        },
        {
            name: "teardown functional environment",
            testMatch: /global\.teardown\.ts$/,
        },
    ],
})

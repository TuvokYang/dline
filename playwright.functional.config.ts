import { defineConfig } from "@playwright/test"
import baseConfig, { PRESSURE_E2E_TAG } from "./playwright.config"

export const FUNCTIONAL_E2E_MATCH = /(?:^|[\\/])functional[\\/].*\.test\.ts$/

process.env.DLINE_E2E_FAST_RETRIES ??= "true"

export default defineConfig({
    ...baseConfig,
    // Each worker launches its own VS Code and extension host. Four concurrent instances starve the
    // CI runner: single UI waits that take seconds locally then exceed their bounds, and a test that
    // passes in 25s locally hits its budget. Two workers keep the suite inside the job timeout while
    // leaving the runner enough CPU for the app under test.
    workers: 2,
    testMatch: FUNCTIONAL_E2E_MATCH,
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
            dependencies: ["setup functional environment"],
        },
        {
            name: "teardown functional environment",
            testMatch: /global\.teardown\.ts$/,
        },
    ],
})

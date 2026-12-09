import { defineConfig } from "vitest/config"
import { createBackendProject } from "./vitest.backend-projects"

export default defineConfig({
    test: {
        // The smoke gate proves the harness boots and the startup contracts that
        // every other test project depends on still hold. It covers the top-level
        // `src/__tests__` project instead of a single placeholder file, so the gate
        // keeps real coverage and cannot silently lose it through one deletion.
        projects: [createBackendProject("backend-smoke", ["src/__tests__/**/*.test.ts"])],
    },
})

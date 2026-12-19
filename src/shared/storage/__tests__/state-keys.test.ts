/**
 * State Keys Type Safety Tests
 *
 * This test suite validates the type safety guarantees of the state-keys module,
 * which uses a single-source-of-truth pattern where types are auto-generated from
 * field definition objects.
 *
 * ## Type Safety Model
 *
 * The state-keys module generates TypeScript types from runtime objects using:
 * 1. Field definition objects with `default` values (e.g., `{ default: true as boolean }`)
 * 2. `satisfies FieldDefinitions` constraint to enforce structure
 * 3. `BuildInterface<T>` mapped type to extract types from `default` values
 *
 * ## Known Limitations (What These Tests Catch)
 *
 * The `as` type assertions on default values are TRUSTED by TypeScript. This means:
 * - `{ default: "foo" as number }` would compile but be wrong at runtime
 * - `{ default: undefined as string }` compiles but `string` doesn't include `undefined`
 *
 * These tests provide runtime validation to catch such mismatches that TypeScript cannot.
 *
 * ## What These Tests Validate
 *
 * 1. **Key Synchronization**: Generated key arrays match the source objects
 * 2. **Type Guard Correctness**: `isGlobalStateKey`, `isSettingsKey`, etc. work correctly
 * 3. **Default Value Retrieval**: `getDefaultValue` returns the documented defaults
 * 4. **Transform Functions**: Transforms produce values of the correct type
 * 5. **Metadata**: `isAsync` / `isComputed` identify the expected fields
 * 6. **Key Safety**: empty, special-character and prototype-pollution keys stay rejected
 *
 * ## Running Tests
 *
 * ```bash
 * npm run test:unit -- --grep "State Keys"
 * ```
 */

import { expect } from "chai"
import { describe, it } from "vitest"
import { DEFAULT_CHAT_INPUT_SEND_SHORTCUT } from "../../ChatInputSendShortcut"

import {
    applyTransform,
    GLOBAL_STATE_DEFAULTS,
    GlobalStateAndSettingKeys,
    type GlobalStateAndSettingsKey,
    getDefaultValue,
    hasTransform,
    isAsyncProperty,
    isComputedProperty,
    isGlobalStateKey,
    isLocalStateKey,
    isSecretKey,
    isSettingsKey,
    LocalStateKeys,
    SETTINGS_DEFAULTS,
    SETTINGS_TRANSFORMS,
    SecretKeys,
    SettingsKeys,
} from "../state-keys"

// ============================================================================
// Test Helpers
// ============================================================================

/**
 * Validates that a value matches the expected TypeScript type at runtime.
 * This catches cases where `as` assertions mask type mismatches.
 */
function assertTypeMatch(value: unknown, expectedType: string, key: string): void {
    const actualType = value === null ? "null" : Array.isArray(value) ? "array" : typeof value

    if (expectedType === "array") {
        expect(Array.isArray(value), `${key}: expected array, got ${actualType}`).to.be.true
    } else if (expectedType === "object") {
        expect(actualType, `${key}: expected object, got ${actualType}`).to.equal("object")
        expect(value, `${key}: expected object, got null`).to.not.be.null
        expect(Array.isArray(value), `${key}: expected object, got array`).to.be.false
    } else if (expectedType === "undefined") {
        expect(value, `${key}: expected undefined, got ${actualType}`).to.be.undefined
    } else {
        expect(actualType, `${key}: expected ${expectedType}, got ${actualType}`).to.equal(expectedType)
    }
}

// ============================================================================
// Tests
// ============================================================================

describe("State Keys Type Safety", () => {
    describe("Type-Value Consistency", () => {
        /**
         * Defaults are spread into persisted state and merged with stored values,
         * so they must be plain objects rather than class instances.
         */
        it("should have object defaults that are plain objects", () => {
            const allDefaults = { ...GLOBAL_STATE_DEFAULTS, ...SETTINGS_DEFAULTS } as Record<string, unknown>

            for (const [key, value] of Object.entries(allDefaults)) {
                if (typeof value === "object" && value !== null && !Array.isArray(value)) {
                    // Verify it's a plain object
                    expect(Object.getPrototypeOf(value), `${key} should be a plain object`).to.equal(Object.prototype)
                }
            }
        })
    })

    describe("Key Array Synchronization", () => {
        /**
         * These tests ensure the generated key arrays stay in sync with
         * their source objects. A mismatch could cause runtime errors.
         */

        it("should have SettingsKeys match SETTINGS_DEFAULTS keys", () => {
            const defaultKeys = Object.keys(SETTINGS_DEFAULTS)
            const exportedKeys = new Set<string>(SettingsKeys)

            // Every key in defaults should be in the exported array
            for (const key of defaultKeys) {
                expect(exportedKeys.has(key), `SettingsKeys missing key: ${key}`).to.be.true
            }
        })

        it("should have GlobalStateAndSettingKeys be a superset of SettingsKeys", () => {
            const combinedSet = new Set<string>(GlobalStateAndSettingKeys)

            for (const key of SettingsKeys) {
                expect(combinedSet.has(key), `GlobalStateAndSettingKeys missing settings key: ${key}`).to.be.true
            }
        })

        it("should have no duplicate keys in exported arrays", () => {
            expect(new Set(SettingsKeys).size, "SettingsKeys has duplicates").to.equal(SettingsKeys.length)
            expect(new Set(SecretKeys).size, "SecretKeys has duplicates").to.equal(SecretKeys.length)
            expect(new Set(LocalStateKeys).size, "LocalStateKeys has duplicates").to.equal(LocalStateKeys.length)
            expect(new Set(GlobalStateAndSettingKeys).size, "GlobalStateAndSettingKeys has duplicates").to.equal(
                GlobalStateAndSettingKeys.length,
            )
        })
    })

    describe("Type Guard Functions", () => {
        /**
         * Type guards narrow `string` to specific key types.
         * These tests ensure they correctly identify valid keys.
         */

        it("should correctly identify GlobalState keys", () => {
            // Known GlobalState keys from the defaults
            const knownGlobalStateKeys = Object.keys(GLOBAL_STATE_DEFAULTS)

            for (const key of knownGlobalStateKeys) {
                expect(isGlobalStateKey(key), `${key} should be a GlobalStateKey`).to.be.true
            }

            // Non-existent keys should return false
            expect(isGlobalStateKey("nonExistentKey123")).to.be.false
            expect(isGlobalStateKey("")).to.be.false
        })

        it("should correctly identify Settings keys", () => {
            for (const key of SettingsKeys) {
                expect(isSettingsKey(key), `${key} should be a SettingsKey`).to.be.true
            }

            expect(isSettingsKey("nonExistentKey123")).to.be.false
        })

        it("should correctly identify Secret keys", () => {
            // Sample known secret keys
            const knownSecretKeys = ["apiKey", "openRouterApiKey", "awsAccessKey"]

            for (const key of knownSecretKeys) {
                expect(isSecretKey(key), `${key} should be a SecretKey`).to.be.true
            }

            expect(isSecretKey("notASecretKey")).to.be.false
        })

        it("should correctly identify LocalState keys", () => {
            for (const key of LocalStateKeys) {
                expect(isLocalStateKey(key), `${key} should be a LocalStateKey`).to.be.true
            }

            expect(isLocalStateKey("notALocalStateKey")).to.be.false
        })
    })

    describe("Default Value Retrieval", () => {
        /**
         * Tests for the getDefaultValue utility function.
         */
        it("should enable subagent features by default", () => {
            expect(SETTINGS_DEFAULTS.subagentsEnabled).to.equal(true)
            expect(getDefaultValue("subagentsEnabled")).to.equal(true)
        })

        it("should enable MCP by default", () => {
            expect(SETTINGS_DEFAULTS.mcpEnabled).to.equal(true)
            expect(getDefaultValue("mcpEnabled")).to.equal(true)
        })

        it("should keep external file checkpoints off by default", () => {
            expect(SETTINGS_DEFAULTS.externalFileCheckpointsEnabled).to.equal(false)
            expect(getDefaultValue("externalFileCheckpointsEnabled")).to.equal(false)
        })

        it("should enable automatic context compaction by default", () => {
            expect(SETTINGS_DEFAULTS.useAutoCondense).to.equal(true)
            expect(getDefaultValue("useAutoCondense")).to.equal(true)
        })

        it("disables periodic full environment refreshes by default", () => {
            expect(SETTINGS_DEFAULTS.environmentResetInterval).to.equal(0)
            expect(getDefaultValue("environmentResetInterval")).to.equal(0)
        })

        it("should send chat input with Enter by default", () => {
            expect(SETTINGS_DEFAULTS.chatInputSendShortcut).to.equal(DEFAULT_CHAT_INPUT_SEND_SHORTCUT)
            expect(getDefaultValue("chatInputSendShortcut")).to.equal(DEFAULT_CHAT_INPUT_SEND_SHORTCUT)
        })

        it("should default terminal command kill timeout to 1800 seconds", () => {
            expect(getDefaultValue("terminalCommandTimeoutSeconds" as GlobalStateAndSettingsKey)).to.equal(1800)
        })

        it("should default foreground command handoff to 10 seconds", () => {
            expect(getDefaultValue("terminalCommandHandoffSeconds" as GlobalStateAndSettingsKey)).to.equal(10)
        })

        it("should return correct default values for known keys", () => {
            // Test a few known defaults
            const testCases: Array<{ key: GlobalStateAndSettingsKey; expectedType: string }> = [
                { key: "autoApprovalSettings", expectedType: "object" },
                { key: "browserSettings", expectedType: "object" },
                { key: "shellIntegrationTimeout", expectedType: "number" },
                { key: "preferredLanguage", expectedType: "string" },
                { key: "yoloModeToggled", expectedType: "boolean" },
                { key: "autoApproveAllToggled", expectedType: "boolean" },
            ]

            for (const { key, expectedType } of testCases) {
                const value = getDefaultValue(key)
                if (value !== undefined) {
                    assertTypeMatch(value, expectedType, `getDefaultValue(${key})`)
                }
            }
        })
    })

    describe("Transform Functions", () => {
        /**
         * Tests for transform functions that modify values before storage.
         */

        it("should correctly identify keys without transforms", () => {
            expect(hasTransform("nonExistentKey")).to.be.false
            expect(hasTransform("")).to.be.false
        })

        it("should apply transforms without throwing", () => {
            const keysWithTransforms = Object.keys(SETTINGS_TRANSFORMS)

            for (const key of keysWithTransforms) {
                // Transform should handle various inputs gracefully
                expect(() => applyTransform(key, {})).to.not.throw()
                expect(() => applyTransform(key, undefined)).to.not.throw()
                expect(() => applyTransform(key, null)).to.not.throw()
            }
        })

        it("should pass through values for keys without transforms", () => {
            const testValue = { test: "value" }
            const result = applyTransform("keyWithoutTransform", testValue)

            expect(result).to.equal(testValue)
        })

        it("should merge defaults in browserSettings transform", () => {
            if (hasTransform("browserSettings")) {
                const partial = { viewport: { width: 800, height: 600 } }
                const result = applyTransform("browserSettings", partial)

                expect(result).to.be.an("object")
                expect(result.viewport).to.deep.equal({ width: 800, height: 600 })
            }
        })

        it("should keep a persisted environment reset interval inside the supported turns", () => {
            expect(applyTransform("environmentResetInterval", 9999)).to.equal(256)
            expect(applyTransform("environmentResetInterval", -3)).to.equal(0)
            expect(applyTransform("environmentResetInterval", 0)).to.equal(0)
            expect(applyTransform("environmentResetInterval", 20)).to.equal(20)
            expect(applyTransform("environmentResetInterval", "12")).to.equal(12)
            expect(applyTransform("environmentResetInterval", "broken")).to.equal(0)
            expect(applyTransform("environmentResetInterval", null)).to.equal(0)
            expect(applyTransform("environmentResetInterval", {})).to.equal(0)
        })
    })

    describe("Metadata Properties", () => {
        /**
         * Tests for isAsync and isComputed metadata flags.
         */

        it("should correctly identify async properties", () => {
            // taskHistory is known to be async
            expect(isAsyncProperty("taskHistory")).to.be.true
            expect(isAsyncProperty("preferredLanguage")).to.be.false
            expect(isAsyncProperty("nonExistent")).to.be.false
        })

        it("should correctly identify computed properties", () => {
            // planActSeparateModelsSetting is known to be computed
            expect(isComputedProperty("planActSeparateModelsSetting")).to.be.true
            expect(isComputedProperty("preferredLanguage")).to.be.false
            expect(isComputedProperty("nonExistent")).to.be.false
        })
    })

    describe("Edge Cases", () => {
        /**
         * Tests for edge cases and boundary conditions.
         */

        it("should handle empty string keys gracefully", () => {
            expect(isGlobalStateKey("")).to.be.false
            expect(isSettingsKey("")).to.be.false
            expect(isSecretKey("")).to.be.false
            expect(isLocalStateKey("")).to.be.false
        })

        it("should handle keys with special characters", () => {
            // The cline:clineAccountId key has a colon
            expect(SecretKeys).to.include("cline:clineAccountId")
            expect(isSecretKey("cline:clineAccountId")).to.be.true
        })

        it("should not have keys that could cause prototype pollution", () => {
            const dangerousKeys = ["__proto__", "constructor", "prototype"]

            for (const key of dangerousKeys) {
                expect(isGlobalStateKey(key), `${key} should not be a GlobalStateKey`).to.be.false
                expect(isSettingsKey(key), `${key} should not be a SettingsKey`).to.be.false
                expect(isSecretKey(key), `${key} should not be a SecretKey`).to.be.false
            }
        })
    })
})

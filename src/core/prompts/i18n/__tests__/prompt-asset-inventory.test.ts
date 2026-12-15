import { stat } from "node:fs/promises"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { englishPromptGroups, englishPrompts } from "../en"

const namespaces = [
    "accessMcpResource",
    "agentRole",
    "applyPatch",
    "askFollowupQuestion",
    "attemptCompletion",
    "browserAction",
    "capabilitiesCore",
    "capabilityCatalog",
    "commands",
    "contextManagement",
    "deepPlanning5Step",
    "deepPlanningGeneric",
    "editingFiles",
    "execution",
    "executeCommand",
    "feedback",
    "filesystemOperation",
    "findReferences",
    "focusChain",
    "generateExplanation",
    "generateImage",
    "generateReport",
    "inputQueue",
    "killCommand",
    "listCodeDefinitionNames",
    "listFiles",
    "loadCapability",
    "loadMcpDocumentation",
    "loadMcpDocumentationTool",
    "makePlan",
    "mcp",
    "objective",
    "phaseReport",
    "qnaRespond",
    "readFile",
    "rename",
    "replaceInFile",
    "replaceText",
    "responses",
    "resumeProvenance",
    "rules",
    "runtimeEnvironment",
    "searchFiles",
    "skills",
    "spawnTask",
    "subagent",
    "systemInfo",
    "taskProgress",
    "toolHandlers",
    "toolUseExamples",
    "toolUseFormatting",
    "toolUseGuidelines",
    "toolUseIndex",
    "toolUseTools",
    "uiPreview",
    "useMcpTool",
    "userAuthority",
    "userCommunication",
    "userInstructions",
    "variants.lite",
    "variants.standard",
    "webFetch",
    "webSearch",
    "workflows",
    "workingRespond",
    "writeToFile",
    "xmlProjection",
]

describe("prompt asset inventory", () => {
    it("keeps the registered English namespace inventory complete", () => {
        expect(Object.keys(englishPrompts).sort()).toEqual([...namespaces].sort())
    })

    it("locates every registered source in its owning domain", async () => {
        expect(englishPromptGroups.map(({ name }) => name)).toEqual(["system", "tools", "commands", "variants"])
        await Promise.all(
            englishPromptGroups.flatMap(({ name, modules }) =>
                modules.map(async ({ source }) => {
                    expect(source.startsWith(`i18n/en/${name}/`), source).toBe(true)
                    expect((await stat(resolve(__dirname, "../..", source))).isFile(), source).toBe(true)
                }),
            ),
        )
    })
})

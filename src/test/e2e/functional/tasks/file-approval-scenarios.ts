import { readFile, writeFile } from "node:fs/promises"
import * as path from "node:path"
import type { ClineApiServerMock } from "@e2e/fixtures/server"
import { sendTask, setAutoApproveAction } from "@e2e/utils/task-tool-fixture"
import { expect, type Frame } from "@playwright/test"

export interface ApprovalFixtures {
    server: ClineApiServerMock
    sidebar: Frame
    workspaceDir: string
}

export async function checkReplaceText({ server, sidebar, workspaceDir }: ApprovalFixtures, mode: "manual" | "project") {
    const manual = mode === "manual"
    const relativePath = `replace-text-${mode}-approval.txt`
    const absolutePath = path.join(workspaceDir, relativePath)
    const marker = `E2E_REPLACE_TEXT_${mode.toUpperCase()}`
    const before = `${marker}_BEFORE`
    const after = `${marker}_AFTER`
    const result = `${marker}_APPROVAL_OK`
    const callId = `call_replace_text_${mode}`
    await writeFile(absolutePath, `${before}\n`, "utf8")

    await setAutoApproveAction(sidebar, "Edit project files", !manual)
    server.enqueueOpenAiResponses(
        {
            type: "tool",
            id: callId,
            name: "replace_text",
            arguments: { file_pattern: relativePath, find: before, replace: after, literal: true, dry_run: false },
        },
        {
            type: "tool",
            id: `${callId}_completion`,
            name: "attempt_completion",
            arguments: { result },
            expectedToolResults: [{ callId, contentIncludes: after }],
        },
    )

    const approve = sidebar.getByText("Approve", { exact: true })
    const reject = sidebar.getByText("Reject", { exact: true })
    await sendTask(
        sidebar,
        manual
            ? "Replace the manual marker after explicit approval."
            : "Replace the project marker under project-edit auto-approval.",
    )
    if (manual) {
        await expect(approve).toBeVisible({ timeout: 60_000 })
        await expect(reject).toBeVisible()
        await approve.click()
    }

    await expect(sidebar.getByText(result, { exact: false }).last()).toBeVisible({ timeout: 60_000 })
    if (manual) {
        await expect(sidebar.getByText("Interaction was not accepted", { exact: false })).toHaveCount(0)
    } else {
        await expect(approve).toHaveCount(0)
        await expect(reject).toHaveCount(0)
    }
    await expect.poll(() => readFile(absolutePath, "utf8")).toContain(after)
}

const ORIGINAL = [
    "export function alpha(value: number): number {",
    "  const doubled = value * 2",
    "  const tripled = value * 3",
    "  return doubled + tripled",
    "}",
    "",
    "export function beta(): string {",
    '  return "beta"',
    "}",
    "",
].join("\n")

const EXPECTED = [
    "export function alpha(value: number): number {",
    "  return value * 5",
    "}",
    "",
    "export function beta(): string {",
    '  return "beta"',
    "}",
    "",
].join("\n")

// The return statement makes the SKIP tail unique after the prefix head. A
// bare closing brace would also match the end of beta.
const PREFIX_SKIP_DIFF = [
    "------- SEARCH",
    "export function alpha",
    "....... SKIP",
    "  return doubled + tripled",
    "}",
    "=======",
    "export function alpha(value: number): number {",
    "  return value * 5",
    "}",
    "+++++++ REPLACE",
].join("\n")

// The indentation prefix matches one return statement in each function.
const AMBIGUOUS_DIFF = ["------- SEARCH", "  return", "=======", "  return 0", "+++++++ REPLACE"].join("\n")

export async function checkLineMatching({ server, sidebar, workspaceDir }: ApprovalFixtures) {
    const relativePath = "e2e-line-match.ts"
    const filePath = path.join(workspaceDir, relativePath)
    await writeFile(filePath, ORIGINAL.replaceAll("\n", "\r\n"), "utf8")
    const readTarget = () => readFile(filePath, "utf8")

    server.enqueueOpenAiResponses(
        {
            type: "tool",
            id: "call_prefix_skip",
            name: "replace_in_file",
            arguments: { path: relativePath, diff: PREFIX_SKIP_DIFF },
        },
        {
            type: "tool",
            id: "call_ambiguous",
            name: "replace_in_file",
            arguments: { path: relativePath, diff: AMBIGUOUS_DIFF },
            expectedToolResults: [
                {
                    callId: "call_prefix_skip",
                    contentIncludes: [
                        "successfully replaced",
                        "replaced original lines 1-5, including 2 lines inside the SKIP range",
                    ],
                },
            ],
        },
        {
            type: "tool",
            id: "call_line_match_done",
            name: "attempt_completion",
            arguments: { result: "E2E_LINE_MATCH_OK" },
            expectedToolResults: [
                { callId: "call_ambiguous", contentIncludes: ["SEARCH content matches 2 locations", "starting at lines 2, 6"] },
            ],
        },
    )

    await sendTask(sidebar, "Shorten alpha, then try an ambiguous edit.")
    const approve = sidebar.getByText("Approve", { exact: true })
    await expect(approve).toBeVisible({ timeout: 60_000 })
    await approve.click()
    await expect.poll(readTarget, { timeout: 30_000 }).toBe(EXPECTED)

    // Matching happens after approval. The ambiguous edit must be rejected
    // even after the user approves the tool call.
    await expect.poll(() => server.openAiRequestCount, { timeout: 60_000 }).toBe(2)
    await expect(approve).toBeVisible({ timeout: 60_000 })
    await approve.click()
    await expect(sidebar.getByText("E2E_LINE_MATCH_OK", { exact: false }).first()).toBeVisible({ timeout: 60_000 })
    expect(await readTarget()).toBe(EXPECTED)
}

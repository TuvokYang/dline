import {
    MergeWorktreeResult,
    Worktree,
    WorktreeDefaults,
    WorktreeIncludeStatus,
    WorktreeList,
    WorktreeResult,
} from "@shared/proto/dline/worktree"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { expect, spyOn, userEvent, within } from "storybook/test"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import { WorktreeServiceClient } from "@/services/grpc-client"
import WorktreesView from "./WorktreesView"

const noop = () => undefined

const current = Worktree.create({
    path: "/sample/client",
    branch: "dev",
    commitHash: "8a005238835114350b29403c079f1eb659cce361",
    isCurrent: true,
    isBare: false,
    isDetached: false,
    isLocked: false,
})
const feature = Worktree.create({
    path: "/sample/client/.worktrees/ws-106",
    branch: "feature/ws-106-unified-task-platform",
    commitHash: "5d326c2bf9d75ac06fc71343c77593a305e8a1c7",
    isCurrent: false,
    isBare: false,
    isDetached: false,
    isLocked: false,
})

const success = MergeWorktreeResult.create({
    success: true,
    message: "Successfully merged 'feature/ws-106-unified-task-platform' into 'dev'",
    sourceBranch: feature.branch,
    targetBranch: "dev",
})
let mergeResult: MergeWorktreeResult = success

const meta = {
    title: "Views/Worktrees",
    component: WorktreesView,
    args: { onDone: noop },
    parameters: { layout: "fullscreen" },
    decorators: [createStorybookDecorator({ uiLanguage: "zh-CN" }, "max-w-none")],
    beforeEach: () => {
        mergeResult = success
        const spies = [
            spyOn(WorktreeServiceClient, "listWorktrees").mockResolvedValue(
                WorktreeList.create({ worktrees: [current, feature], isGitRepo: true }),
            ),
            spyOn(WorktreeServiceClient, "getWorktreeIncludeStatus").mockResolvedValue(
                WorktreeIncludeStatus.create({ exists: true, hasGitignore: true, gitignoreContent: "" }),
            ),
            spyOn(WorktreeServiceClient, "getWorktreeDefaults").mockResolvedValue(
                WorktreeDefaults.create({
                    suggestedBranch: "worktree/dline-abc12",
                    suggestedPath: "/sample/client/.worktrees/dline-abc12",
                }),
            ),
            spyOn(WorktreeServiceClient, "mergeWorktree").mockImplementation(async () => mergeResult),
            spyOn(WorktreeServiceClient, "switchWorktree").mockResolvedValue(
                WorktreeResult.create({ success: true, message: "Switched" }),
            ),
            spyOn(WorktreeServiceClient, "deleteWorktree").mockResolvedValue(
                WorktreeResult.create({ success: true, message: "Worktree removed" }),
            ),
            spyOn(WorktreeServiceClient, "createWorktree").mockResolvedValue(
                WorktreeResult.create({ success: true, message: "Worktree created" }),
            ),
        ]
        return () => {
            for (const spy of spies) spy.mockRestore()
        }
    },
} satisfies Meta<typeof WorktreesView>
export default meta
type Story = StoryObj<typeof meta>

export const Page: Story = {}

export const MergeDialog: Story = {
    play: async ({ canvasElement }) => {
        const page = within(canvasElement.ownerDocument.body)
        await userEvent.click(await page.findByRole("button", { name: "合并到 dev" }))
        await expect(await page.findByRole("heading", { name: "合并工作树" })).toBeVisible()
    },
}

export const MergeConflict: Story = {
    play: async ({ canvasElement }) => {
        mergeResult = MergeWorktreeResult.create({
            success: false,
            message: "Merge conflict detected. 2 file(s) have conflicts.",
            hasConflicts: true,
            conflictingFiles: ["src/core/controller/worktree/mergeWorktree.ts", "src/utils/git-worktree.ts"],
            sourceBranch: feature.branch,
            targetBranch: "dev",
        })
        const page = within(canvasElement.ownerDocument.body)
        await userEvent.click(await page.findByRole("button", { name: "合并到 dev" }))
        await expect(await page.findByRole("heading", { name: "合并工作树" })).toBeVisible()
    },
}

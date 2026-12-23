import { VcsType } from "@shared/multi-root/types"
import { MergeWorktreeResult, Worktree, WorktreeList } from "@shared/proto/dline/worktree"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { expect, fn, spyOn, userEvent, within } from "storybook/test"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import { WorktreeServiceClient } from "@/services/grpc-client"
import { WorkspaceIndicator } from "./WorkspaceIndicator"

const repo = {
    path: "/sample/client",
    vcs: VcsType.Git,
    worktree: { path: "/sample/client", branch: "dev", commit: "8a005238835114350b29403c079f1eb659cce361" },
}
const feature = {
    path: "/sample/client/.worktrees/ws-106",
    branch: "feature/ws-106-unified-task-platform",
    commit: "5d326c2bf9d75ac06fc71343c77593a305e8a1c7",
}
const notes = { path: "/sample/notes", vcs: VcsType.None }
const meta = {
    title: "Chat/Workspace Indicator",
    component: WorkspaceIndicator,
    args: { roots: [repo], primary: 0, worktreesEnabled: { featureFlag: true, user: true } },
    decorators: [
        (Story) => (
            <div className="chat-composer mx-2 mt-[50vh] pb-3">
                <Story />
            </div>
        ),
    ],
} satisfies Meta<typeof WorkspaceIndicator>
export default meta

type Story = StoryObj<typeof meta>

export const Single: Story = {}
export const Disabled: Story = { args: { roots: [repo, notes], worktreesEnabled: { featureFlag: true, user: false } } }
export const NoGit: Story = { args: { roots: [notes] } }
export const Multiple: Story = {
    args: {
        roots: [
            repo,
            {
                path: "/sample/long-workspace-folder-name-for-narrow-views",
                vcs: VcsType.Git,
                worktree: { path: "/sample", branch: "feature/long-branch-for-narrow-views" },
            },
            { path: "/sample/review", vcs: VcsType.Git, worktree: { path: "/sample/review", commit: "76543210abcdef" } },
            notes,
        ],
    },
}

/*
 * The unified worktree picker: the composer trigger shows the current branch, the
 * tooltip and menu show the current path, each other worktree offers "merge into
 * <current branch>", and the footer opens the worktrees view. No standalone commit
 * hash is shown anywhere.
 */
const worktreesStory: Story = {
    args: {
        onManageWorktrees: fn(),
        roots: [repo],
    },
    decorators: [createStorybookDecorator({ uiLanguage: "zh-CN" })],
    beforeEach: () => {
        const list = spyOn(WorktreeServiceClient, "listWorktrees").mockResolvedValue(
            WorktreeList.create({
                worktrees: [
                    Worktree.create({
                        path: repo.worktree.path,
                        branch: "dev",
                        commitHash: repo.worktree.commit,
                        isCurrent: true,
                    }),
                    Worktree.create({ path: feature.path, branch: feature.branch, commitHash: feature.commit }),
                ],
                isGitRepo: true,
            }),
        )
        const merge = spyOn(WorktreeServiceClient, "mergeWorktree").mockResolvedValue(
            MergeWorktreeResult.create({
                success: true,
                message: "Successfully merged 'feature/ws-106-unified-task-platform' into 'dev' and removed worktree",
                sourceBranch: feature.branch,
                targetBranch: "dev",
            }),
        )
        return () => {
            list.mockRestore()
            merge.mockRestore()
        }
    },
}

export const Worktrees: Story = { ...worktreesStory }

export const WorktreeMenu: Story = {
    ...worktreesStory,
    play: async ({ canvasElement }) => {
        await userEvent.click(within(canvasElement).getByTestId("worktree-indicator"))
        const menu = await within(canvasElement.ownerDocument.body).findByRole("dialog", { name: "Git 工作树" })
        await expect(await within(menu).findByRole("button", { name: /feature\/ws-106-unified-task-platform/ })).toBeVisible()
        await expect(within(menu).getByRole("button", { name: "合并到 dev" })).toBeVisible()
        await expect(within(menu).getByRole("button", { name: "管理工作树…" })).toBeVisible()
        await expect(within(menu).queryByText(/8a005238/)).toBeNull()
    },
}

export const MergeDialog: Story = {
    ...worktreesStory,
    play: async ({ canvasElement }) => {
        const page = within(canvasElement.ownerDocument.body)
        await userEvent.click(within(canvasElement).getByTestId("worktree-indicator"))
        await userEvent.click(await page.findByRole("button", { name: "合并到 dev" }))
        await expect(await page.findByRole("heading", { name: "合并工作树" })).toBeVisible()
    },
}

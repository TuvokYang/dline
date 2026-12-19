import { VcsType } from "@shared/multi-root/types"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { WorkspaceIndicator } from "./WorkspaceIndicator"

const repo = {
    path: "/sample/client",
    vcs: VcsType.Git,
    worktree: { path: "/sample/client", branch: "dev", commit: "1234567890abcdef" },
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

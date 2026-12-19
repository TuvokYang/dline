import { VcsType } from "@shared/multi-root/types"
import type { ChatStoryStateOverrides } from "./chatStoryFixtures"

export const layoutWorkspaces = {
    worktreesEnabled: { featureFlag: true, user: true },
    isMultiRootWorkspace: true,
    primaryRootIndex: 0,
    workspaceRoots: [
        {
            path: "/sample/dline",
            vcs: VcsType.Git,
            worktree: { path: "/sample/dline", branch: "dev" },
            linkedWorktrees: [
                { path: "/sample/dline-chat", branch: "feature/chat" },
                { path: "/sample/dline-review", commit: "76543210abcdef" },
            ],
        },
        {
            path: "/sample/docs",
            vcs: VcsType.Git,
            worktree: { path: "/sample/docs", branch: "main" },
            linkedWorktrees: [{ path: "/sample/docs-guide", branch: "docs/guide" }],
        },
        { path: "/sample/notes", vcs: VcsType.None },
    ],
} satisfies ChatStoryStateOverrides

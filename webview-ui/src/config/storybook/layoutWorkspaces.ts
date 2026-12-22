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
        },
        {
            path: "/sample/docs",
            vcs: VcsType.Git,
            worktree: { path: "/sample/docs", branch: "main" },
        },
        { path: "/sample/notes", vcs: VcsType.None },
    ],
} satisfies ChatStoryStateOverrides

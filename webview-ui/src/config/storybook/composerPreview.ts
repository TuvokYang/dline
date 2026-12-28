import { BUILTIN_INPUT_SEMANTICS } from "@shared/input-semantics/catalog"
import { capabilityCommandIdentity } from "@shared/input-semantics/command-namespace"
import { toProtoInputSemanticCatalog } from "@shared/proto-conversions/input-semantics/catalog"
import { spyOn } from "storybook/test"
import { codexUsageFixture } from "@/components/settings/providers/usageStoryFixtures"
import { SlashServiceClient } from "@/services/grpc-client"
import type { ChatStoryStateOverrides } from "./chatStoryFixtures"
import { mockLayoutModels } from "./layoutModels"

const skill = "check-layout"
const profileId = "layout-profile"

export const composerState: ChatStoryStateOverrides = {
    mode: "act",
    profileCatalogRevision: 2,
    apiConfiguration: { actModeProfileId: profileId, planModeProfileId: profileId },
    accountUsage: { ...codexUsageFixture, profileId },
    localSkillsToggles: { [`.agents/skills/${skill}/SKILL.md`]: true },
}

export function mockComposer() {
    const restoreModels = mockLayoutModels("codex:workspace-primary-model:2", "workspace-primary-model")
    const catalog = toProtoInputSemanticCatalog({
        revision: 1,
        descriptors: [
            ...BUILTIN_INPUT_SEMANTICS,
            {
                ...capabilityCommandIdentity({ namespace: "skill", name: skill }),
                dynamic: true,
                kind: "command",
                payload: "capability",
                composition: "combinable",
                lifecycle: "turn",
            },
        ],
    })
    const subscription = spyOn(SlashServiceClient, "subscribeToInputSemanticCatalog").mockImplementation((_, handlers) => {
        handlers.onResponse(catalog)
        return () => {}
    })
    return () => {
        subscription.mockRestore()
        restoreModels()
    }
}

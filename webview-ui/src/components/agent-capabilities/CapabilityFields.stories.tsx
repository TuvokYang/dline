import { VcsType } from "@shared/multi-root/types"
import { RuleFile, ShellEnvironmentProfile, SkillsToggles, SubagentToggles } from "@shared/proto/dline/file"
import { TerminalProfile } from "@shared/proto/dline/state"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { spyOn } from "storybook/test"
import ShellEnvironmentModal from "@/components/chat/ShellEnvironmentModal"
import { ExtensionStateContext, useExtensionState } from "@/context/ExtensionStateContext"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { FileServiceClient } from "@/services/grpc-client"
import NewRuleRow from "./NewRuleRow"
import RuleRow from "./RuleRow"

function ExampleRow({ type, path }: { type: string; path: string }) {
    const [enabled, setEnabled] = useState(true)
    return (
        <RuleRow
            enabled={enabled}
            isGlobal={false}
            rulePath={path}
            ruleType={type}
            toggleRule={(_, value) => setEnabled(value)}
        />
    )
}

function CapabilityFields({ language }: { language: "zh-CN" | "en" }) {
    const state = useExtensionState()
    return (
        <UiLanguageProvider language={language}>
            <ExtensionStateContext.Provider
                value={{
                    ...state,
                    workspaceRoots: [{ name: "dline_test", path: "/sample/workspace", vcs: VcsType.None }],
                    primaryRootIndex: 0,
                    defaultTerminalProfile: "default",
                    availableTerminalProfiles: [
                        TerminalProfile.create({ id: "default", name: "Default" }),
                        TerminalProfile.create({ id: "bash", name: "Bash" }),
                    ],
                }}>
                <main className="composer-menu mx-auto flex h-screen max-w-[720px] flex-col bg-[var(--menu-surface)] py-3 text-foreground">
                    <div className="px-3">
                        <NewRuleRow isGlobal ruleType="subagent" />
                        <ExampleRow path="rules/layout.md" type="cline" />
                        <ExampleRow path="skills/inspection/SKILL.md" type="skill" />
                        <ExampleRow path="workflows/design-board.md" type="workflow" />
                        <NewRuleRow isGlobal={false} ruleType="workflow" />
                    </div>
                    <ShellEnvironmentModal isActive />
                </main>
            </ExtensionStateContext.Provider>
        </UiLanguageProvider>
    )
}

const meta = {
    title: "Capabilities/Fields",
    component: CapabilityFields,
    parameters: { layout: "fullscreen" },
    argTypes: { language: { control: "radio", options: ["zh-CN", "en"] } },
    beforeEach: () => {
        const profiles = new Map<string, ShellEnvironmentProfile>()
        const mocks = [
            spyOn(FileServiceClient, "openFile").mockResolvedValue({}),
            spyOn(FileServiceClient, "deleteRuleFile").mockResolvedValue(RuleFile.create()),
            spyOn(FileServiceClient, "deleteSkillFile").mockResolvedValue(SkillsToggles.create()),
            spyOn(FileServiceClient, "createRuleFile").mockResolvedValue(RuleFile.create()),
            spyOn(FileServiceClient, "createSubagentFile").mockResolvedValue(SubagentToggles.create()),
            spyOn(FileServiceClient, "listCondaEnvironments").mockResolvedValue({ values: [] }),
            spyOn(FileServiceClient, "getShellEnvironmentProfile").mockImplementation(async ({ profile, workspacePath }) => {
                return (
                    profiles.get(profile) ??
                    ShellEnvironmentProfile.create({
                        profile,
                        workspacePath,
                        environment: [{ name: "SAMPLE", value: "demo" }, { name: "UNSET" }],
                    })
                )
            }),
            spyOn(FileServiceClient, "updateShellEnvironmentProfile").mockImplementation(async (request) => {
                const { profile, workspacePath, environment, startupScripts, preCommands, postCommand } = request
                const saved = ShellEnvironmentProfile.create({
                    profile,
                    workspacePath,
                    environment,
                    startupScripts,
                    preCommands,
                    postCommand,
                })
                profiles.set(saved.profile, saved)
                return saved
            }),
        ]
        return () => {
            for (const mock of mocks) mock.mockRestore()
        }
    },
} satisfies Meta<typeof CapabilityFields>

export default meta
export const Editor: StoryObj<typeof meta> = { args: { language: "zh-CN" } }

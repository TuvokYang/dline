import { normalizeApiProfileUses } from "@shared/providers/api-profile-use"
import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { ProfileUsageBadges } from "./ProfileUsageBadges"

describe("speech Profile usage", () => {
    it("normalizes speech alongside existing uses without enabling it implicitly", () => {
        expect(normalizeApiProfileUses(["act", "speech", "act", "plan", "subagents"])).toEqual([
            "act",
            "speech",
            "plan",
            "subagents",
        ])
        expect(normalizeApiProfileUses(["speech"])).toEqual(["speech"])
        expect(normalizeApiProfileUses(["act", "unknown"])).toEqual(["act"])
        expect(normalizeApiProfileUses(undefined)).toEqual([])
    })

    it("shows the speech usage badge only when usedFor includes speech", () => {
        const { rerender } = render(
            <UiLanguageProvider language="en">
                <ProfileUsageBadges usedFor={["act", "plan", "subagents", "speech"]} />
            </UiLanguageProvider>,
        )
        expect(screen.getByText("ACT")).toBeTruthy()
        expect(screen.getByText("PLAN")).toBeTruthy()
        expect(screen.getByText("SUB")).toBeTruthy()
        expect(screen.getByText("SPEECH")).toBeTruthy()
        expect(screen.getByTitle("Used for voice input")).toBeTruthy()

        rerender(
            <UiLanguageProvider language="en">
                <ProfileUsageBadges usedFor={["act", "plan", "subagents"]} />
            </UiLanguageProvider>,
        )
        expect(screen.queryByText("SPEECH")).toBeNull()
    })
})

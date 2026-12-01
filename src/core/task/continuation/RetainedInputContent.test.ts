import type { AdmittedInputPart } from "@shared/input-semantics/admitted-parts"
import { describe, expect, it } from "vitest"
import { renderRetainedInput, renderRetainedInputParts, renderRetainedInputs } from "./RetainedInputContent"

/** Every rendered text part joined back together, with resources shown as a readable marker. */
function asText(parts: readonly AdmittedInputPart[]): string {
    return parts.map((part) => (part.kind === "text" ? part.text : `<${part.kind}:${part.displayName}>`)).join("")
}

function descriptionOf(rendered: string, element: "user_message" | "user_messages"): string {
    const match = new RegExp(`<${element} description="([^"]*)">`).exec(rendered)
    if (!match) throw new Error(`Missing <${element} description> in ${rendered}`)
    return match[1]
}

describe("retained input content", () => {
    it("wraps one input in guidance that keeps the main task in force", () => {
        const rendered = renderRetainedInput("hello")
        const description = descriptionOf(rendered, "user_message")

        expect(rendered.startsWith('<user_message description="')).toBe(true)
        expect(rendered.endsWith("</user_message>")).toBe(true)
        expect(rendered).toContain("hello")
        expect(description).toContain("sent by the user while work was in progress")
        expect(description).toContain("Keep the current task goal")
        expect(description).toContain("fold its request into that order")
        expect(description).toContain("only when the user explicitly asks you to")
    })

    it("shares one guidance across a batch and keeps both inputs as siblings", () => {
        const rendered = renderRetainedInputs(["a", "b"])
        const description = descriptionOf(rendered, "user_messages")

        expect(rendered.startsWith('<user_messages description="')).toBe(true)
        expect(rendered.endsWith("</user_messages>")).toBe(true)
        expect(rendered.match(/<user_message>/g)).toHaveLength(2)
        expect(rendered.match(/Keep the current task goal/g)).toHaveLength(1)
        expect(description).toContain("fold its request into that order")

        const siblings = [...rendered.matchAll(/<user_message>\n([\s\S]*?)\n<\/user_message>/g)].map((match) => match[1])
        expect(siblings).toEqual(["a", "b"])
    })

    it("keeps a resource part where its author placed it and still carries the guidance", () => {
        const image: AdmittedInputPart = {
            kind: "resource",
            entityId: "img-1",
            nodeKind: "image",
            ref: {
                resourceId: "00000000-0000-4000-8000-000000000001",
                expectedContentHash: "a".repeat(64),
                mediaType: "image/png",
                byteLength: 4,
                owner: { kind: "task", taskId: "task-1" },
                generation: 1,
            },
            displayName: "shot.png",
        }
        const parts = renderRetainedInputParts([
            [{ kind: "text", text: "x" }],
            [{ kind: "text", text: "look " }, image, { kind: "text", text: " here" }],
        ])

        expect(parts.filter((part) => part.kind === "resource")).toEqual([image])
        const rendered = asText(parts)
        expect(descriptionOf(rendered, "user_messages")).toContain("Keep the current task goal")
        expect(rendered.match(/Keep the current task goal/g)).toHaveLength(1)
        expect(rendered).toContain("look <resource:shot.png> here")
    })
})

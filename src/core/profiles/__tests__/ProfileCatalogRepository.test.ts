import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { ApiProfile, type ProfileFieldEdit, UpdateApiProfilesRequest } from "@shared/proto/dline/profile"
import { describe, expect, it } from "vitest"
import { applyCatalogMutation, mergeProfileCatalog, ProfileCatalogRepository } from "../ProfileCatalogRepository"

const profile = (id: string, name: string, modelId: string): ApiProfile => ({ id, name, modelId, enabled: true }) as ApiProfile

function applyWireEdit(latest: ApiProfile[], profiles: ApiProfile[], edit: Partial<ProfileFieldEdit>): ApiProfile[] {
    const request = UpdateApiProfilesRequest.create({ profiles, mutation: { update: edit } })
    const decoded = UpdateApiProfilesRequest.decode(UpdateApiProfilesRequest.encode(request).finish())
    if (!decoded.mutation) throw new Error("Expected explicit Profile mutation on the wire")
    return applyCatalogMutation(latest, decoded.profiles, decoded.mutation)
}

describe("explicit Profile Catalog writes", () => {
    const speechProfile = { ...profile("a", "DeepSeek", "deepseek-chat"), provider: "deepseek", usedFor: ["act"] }
    const otherProfile = { ...speechProfile, id: "b", name: "Other" }

    it("keeps a committed speech checkbox when an older window renames another or the same Profile", async () => {
        const baseline = [speechProfile, otherProfile].map((entry) => ApiProfile.create(entry))
        const temp = path.resolve("tmp")
        await mkdir(temp, { recursive: true })
        const directory = await mkdtemp(path.join(temp, "profile-mutation-"))
        const filePath = path.join(directory, "api_profiles.json")
        const read = async () => (JSON.parse(await readFile(filePath, "utf8")) as unknown[]).map(ApiProfile.fromJSON)
        const write = (profiles: ApiProfile[]) => writeFile(filePath, JSON.stringify(profiles.map(ApiProfile.toJSON)), "utf8")
        const options = { filePath, read, write, watch: false }
        const first = new ProfileCatalogRepository(options)
        const second = new ProfileCatalogRepository(options)
        try {
            await write(baseline)
            const displayed = await second.initialize()
            await first.transact((latest) =>
                applyWireEdit(latest, baseline, { profileId: "a", expectedProvider: "deepseek", addUses: ["speech"] }),
            )
            for (const id of ["b", "a"]) {
                const stale = displayed.map((entry) => (entry.id === id ? { ...entry, name: `Renamed ${id}` } : entry))
                await second.transact((latest) =>
                    applyWireEdit(latest, stale, { profileId: id, expectedProvider: "deepseek", fields: ["name"] }),
                )
                expect((await read())[0].usedFor).toEqual(["act", "speech"])
            }
            expect((await read()).map(({ name }) => name)).toEqual(["Renamed a", "Renamed b"])
        } finally {
            await Promise.all([first.dispose(), second.dispose()])
            await rm(directory, { recursive: true, force: true })
        }
    })

    it("removes only the requested use and preserves a concurrent checkbox and text edit", () => {
        const latest = [{ ...speechProfile, name: "New label", usedFor: ["act", "speech", "plan"] }]
        const committed = applyWireEdit(latest, [speechProfile], {
            profileId: "a",
            expectedProvider: "deepseek",
            removeUses: ["speech"],
        })
        expect(committed).toMatchObject([{ name: "New label", usedFor: ["act", "plan"] }])
    })

    it("does not restore a Profile removed by another window", () => {
        expect(() =>
            applyWireEdit([otherProfile], [speechProfile, otherProfile], {
                profileId: "a",
                expectedProvider: "deepseek",
                addUses: ["speech"],
            }),
        ).toThrow(/removed/)
    })
})

describe("mergeProfileCatalog", () => {
    it("preserves a different Profile committed after the client baseline", () => {
        const baseline = [profile("a", "A", "a-1"), profile("b", "B", "b-1")]
        const requested = [profile("a", "A", "a-2"), profile("b", "B", "b-1")]
        const latest = [profile("a", "A", "a-1"), profile("b", "B", "b-2")]

        expect(mergeProfileCatalog(baseline, requested, latest).map(({ id, modelId }) => ({ id, modelId }))).toEqual([
            { id: "a", modelId: "a-2" },
            { id: "b", modelId: "b-2" },
        ])
    })

    it("uses the current commit for the same stable Profile ID", () => {
        const baseline = [profile("a", "A", "a-1")]
        const requested = [profile("a", "A", "a-3")]
        const latest = [profile("a", "A", "a-2")]

        expect(mergeProfileCatalog(baseline, requested, latest)[0]?.modelId).toBe("a-3")
    })

    it("deletes only IDs removed relative to the client baseline", () => {
        const baseline = [profile("a", "A", "a-1")]
        const requested: ApiProfile[] = []
        const latest = [profile("a", "A", "a-1"), profile("b", "B", "b-1")]

        expect(mergeProfileCatalog(baseline, requested, latest).map(({ id }) => id)).toEqual(["b"])
    })

    it("applies a pure reorder of stable Profile IDs", () => {
        const baseline = [profile("a", "A", "a-1"), profile("b", "B", "b-1"), profile("c", "C", "c-1")]
        const requested = [baseline[2], baseline[0], baseline[1]] as ApiProfile[]

        expect(mergeProfileCatalog(baseline, requested, baseline).map(({ id }) => id)).toEqual(["c", "a", "b"])
    })

    it("preserves the latest order when the client only changes fields", () => {
        const baseline = [profile("a", "A", "a-1"), profile("b", "B", "b-1"), profile("c", "C", "c-1")]
        const requested = [profile("a", "A", "a-2"), baseline[1], baseline[2]] as ApiProfile[]
        const latest = [baseline[2], baseline[0], baseline[1]] as ApiProfile[]

        expect(mergeProfileCatalog(baseline, requested, latest).map(({ id, modelId }) => ({ id, modelId }))).toEqual([
            { id: "c", modelId: "c-1" },
            { id: "a", modelId: "a-2" },
            { id: "b", modelId: "b-1" },
        ])
    })

    it("keeps concurrent additions in their latest slots while applying a reorder", () => {
        const baseline = [profile("a", "A", "a-1"), profile("b", "B", "b-1"), profile("c", "C", "c-1")]
        const requested = [baseline[2], baseline[0], baseline[1]] as ApiProfile[]
        const latest = [baseline[0], profile("x", "X", "x-1"), baseline[1], profile("y", "Y", "y-1"), baseline[2]]

        expect(mergeProfileCatalog(baseline, requested, latest).map(({ id }) => id)).toEqual(["c", "x", "a", "y", "b"])
    })

    it("preserves latest order when the client only appends a new Profile", () => {
        const baseline = [profile("a", "A", "a-1"), profile("b", "B", "b-1")]
        const requested = [...baseline, profile("d", "D", "d-1")]
        const latest = [baseline[1], profile("x", "X", "x-1"), baseline[0]]

        expect(mergeProfileCatalog(baseline, requested, latest).map(({ id }) => id)).toEqual(["b", "x", "a", "d"])
    })

    it("does not restore a concurrently deleted Profile while applying a reorder", () => {
        const baseline = [profile("a", "A", "a-1"), profile("b", "B", "b-1"), profile("c", "C", "c-1")]
        const requested = [baseline[2], baseline[0], baseline[1]] as ApiProfile[]
        const latest = [baseline[0], baseline[2]]

        expect(mergeProfileCatalog(baseline, requested, latest).map(({ id }) => id)).toEqual(["c", "a"])
    })

    it("combines reorder, deletion, client addition, and concurrent addition", () => {
        const baseline = [profile("a", "A", "a-1"), profile("b", "B", "b-1"), profile("c", "C", "c-1")]
        const requested = [profile("c", "C", "c-2"), profile("d", "D", "d-1"), baseline[0]] as ApiProfile[]
        const latest = [baseline[0], profile("x", "X", "x-1"), baseline[1], baseline[2]]

        expect(mergeProfileCatalog(baseline, requested, latest).map(({ id, modelId }) => ({ id, modelId }))).toEqual([
            { id: "c", modelId: "c-2" },
            { id: "x", modelId: "x-1" },
            { id: "d", modelId: "d-1" },
            { id: "a", modelId: "a-1" },
        ])
    })

    it("records the previous name when a stable Profile is renamed", () => {
        const baseline = [profile("a", "Alpha", "a-1")]
        const requested = [profile("a", "Renamed Alpha", "a-1")]

        expect(mergeProfileCatalog(baseline, requested, baseline)[0]).toMatchObject({
            name: "Renamed Alpha",
            legacyNames: ["Alpha"],
        })
    })

    it("preserves historical names when an older client omits the field", () => {
        const baseline = [profile("a", "Renamed Alpha", "a-1")]
        const requested = [profile("a", "Renamed Alpha", "a-2")]
        const latest = [{ ...profile("a", "Renamed Alpha", "a-1"), legacyNames: ["Alpha", "Older Alpha"] } as ApiProfile]

        expect(mergeProfileCatalog(baseline, requested, latest)[0]).toMatchObject({
            modelId: "a-2",
            legacyNames: ["Alpha", "Older Alpha"],
        })
    })

    it("deduplicates aliases and excludes the current or empty name", () => {
        const baseline = [{ ...profile("a", "Alpha", "a-1"), legacyNames: ["Older Alpha", ""] } as ApiProfile]
        const requested = [
            { ...profile("a", "Renamed Alpha", "a-1"), legacyNames: ["Older Alpha", "Renamed Alpha"] } as ApiProfile,
        ]

        expect(mergeProfileCatalog(baseline, requested, baseline)[0]?.legacyNames).toEqual(["Older Alpha", "Alpha"])
    })
})

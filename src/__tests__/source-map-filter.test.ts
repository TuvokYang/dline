import { describe, expect, it } from "vitest"
import { filterSourceMap, isProjectSource, type RawSourceMap } from "../../scripts/source-map-filter.mjs"

const DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

interface EncodedRow {
    generatedColumn: number
    sourceIndex?: number
    originalLine?: number
    originalColumn?: number
    nameIndex?: number
}

interface DecodedRow {
    generatedColumn: number
    source?: string
    originalLine?: number
    originalColumn?: number
    name?: string
}

// The test encodes and decodes the source map format on its own so the
// production VLQ filter is checked against an independent oracle.
function encodeValue(value: number): string {
    let remaining = value < 0 ? -value * 2 + 1 : value * 2
    let encoded = ""
    do {
        let digit = remaining % 32
        remaining = Math.floor(remaining / 32)
        if (remaining > 0) digit |= 32
        encoded += DIGITS[digit]
    } while (remaining > 0)
    return encoded
}

function encodeMappings(lines: EncodedRow[][]): string {
    let previousSource = 0
    let previousLine = 0
    let previousColumn = 0
    let previousName = 0

    return lines
        .map((segments) => {
            let previousGeneratedColumn = 0
            return segments
                .map((segment) => {
                    let encoded = encodeValue(segment.generatedColumn - previousGeneratedColumn)
                    previousGeneratedColumn = segment.generatedColumn
                    if (segment.sourceIndex === undefined) return encoded

                    encoded += encodeValue(segment.sourceIndex - previousSource)
                    encoded += encodeValue((segment.originalLine ?? 0) - previousLine)
                    encoded += encodeValue((segment.originalColumn ?? 0) - previousColumn)
                    previousSource = segment.sourceIndex
                    previousLine = segment.originalLine ?? 0
                    previousColumn = segment.originalColumn ?? 0
                    if (segment.nameIndex !== undefined) {
                        encoded += encodeValue(segment.nameIndex - previousName)
                        previousName = segment.nameIndex
                    }
                    return encoded
                })
                .join(",")
        })
        .join(";")
}

function decodeValues(raw: string): number[] {
    const values: number[] = []
    let value = 0
    let shift = 0
    for (const char of raw) {
        const digit = DIGITS.indexOf(char)
        value += (digit % 32) * 2 ** shift
        if (digit >= 32) {
            shift += 5
            continue
        }
        const magnitude = Math.floor(value / 2)
        values.push(value % 2 === 1 ? -magnitude : magnitude)
        value = 0
        shift = 0
    }
    return values
}

function decodeMappings(map: RawSourceMap): DecodedRow[][] {
    let source = 0
    let line = 0
    let column = 0
    let name = 0

    return map.mappings.split(";").map((lineText) => {
        let generatedColumn = 0
        if (lineText === "") return []
        return lineText.split(",").map((rawSegment) => {
            const values = decodeValues(rawSegment)
            generatedColumn += values[0]
            const row: DecodedRow = { generatedColumn }
            if (values.length >= 4) {
                source += values[1]
                line += values[2]
                column += values[3]
                row.source = map.sources[source]
                row.originalLine = line
                row.originalColumn = column
                if (values.length >= 5) {
                    name += values[4]
                    row.name = map.names[name]
                }
            }
            return row
        })
    })
}

function resolve(rows: DecodedRow[], generatedColumn: number): DecodedRow | undefined {
    let found: DecodedRow | undefined
    for (const row of rows) {
        if (row.generatedColumn <= generatedColumn) found = row
    }
    return found?.source === undefined ? undefined : found
}

function filteredSampleMap(): RawSourceMap {
    return {
        version: 3,
        sources: ["../src/core/a.ts", "../node_modules/pkg/index.js", "../src/core/b.ts", "webpack:///vendor/x.js"],
        names: ["alpha", "beta", "vendorName"],
        sourcesContent: ["a", "pkg", "b", "vendor"],
        mappings: encodeMappings([
            [
                { generatedColumn: 0, sourceIndex: 0, originalLine: 0, originalColumn: 0 },
                { generatedColumn: 4, sourceIndex: 1, originalLine: 10, originalColumn: 2 },
                { generatedColumn: 8, sourceIndex: 2, originalLine: 5, originalColumn: 1, nameIndex: 0 },
                { generatedColumn: 16, sourceIndex: 3, originalLine: 1, originalColumn: 0, nameIndex: 2 },
            ],
            [
                { generatedColumn: 0, sourceIndex: 1, originalLine: 11, originalColumn: 0 },
                { generatedColumn: 2, sourceIndex: 0, originalLine: 1, originalColumn: 3, nameIndex: 0 },
                { generatedColumn: 6, sourceIndex: 2, originalLine: 5, originalColumn: 2, nameIndex: 1 },
            ],
        ]),
    }
}

describe("filterSourceMap", () => {
    it("recognizes only project sources", () => {
        expect(isProjectSource("../src/core/a.ts")).toBe(true)
        expect(isProjectSource("../src/shared/deep/b.ts")).toBe(true)
        expect(isProjectSource("../node_modules/pkg/index.js")).toBe(false)
        expect(isProjectSource("webpack:///webpack/bootstrap")).toBe(false)
        expect(isProjectSource("https://example.com/vendor.ts")).toBe(false)
        expect(isProjectSource("../package.json")).toBe(false)
    })

    it("keeps project mappings and compacted metadata", () => {
        const { map, stats } = filterSourceMap(filteredSampleMap())

        expect(map.sources).toEqual(["../src/core/a.ts", "../src/core/b.ts"])
        expect(map.sourcesContent).toEqual(["a", "b"])
        expect(map.names).toEqual(["alpha", "beta"])
        expect(stats).toMatchObject({
            sourcesBefore: 4,
            sourcesAfter: 2,
            keptSegments: 4,
            droppedSegments: 3,
        })

        const lines = decodeMappings(map)
        expect(lines[0]).toEqual([
            { generatedColumn: 0, source: "../src/core/a.ts", originalLine: 0, originalColumn: 0 },
            { generatedColumn: 4 },
            { generatedColumn: 8, source: "../src/core/b.ts", originalLine: 5, originalColumn: 1, name: "alpha" },
            { generatedColumn: 16 },
        ])
        expect(lines[1]).toEqual([
            { generatedColumn: 2, source: "../src/core/a.ts", originalLine: 1, originalColumn: 3, name: "alpha" },
            { generatedColumn: 6, source: "../src/core/b.ts", originalLine: 5, originalColumn: 2, name: "beta" },
        ])
    })

    it("ends project mappings before dependency code", () => {
        const { map } = filterSourceMap(filteredSampleMap())
        const lines = decodeMappings(map)

        expect(resolve(lines[0], 0)?.source).toBe("../src/core/a.ts")
        expect(resolve(lines[0], 5)).toBeUndefined()
        expect(resolve(lines[0], 8)).toMatchObject({
            source: "../src/core/b.ts",
            originalLine: 5,
            originalColumn: 1,
            name: "alpha",
        })
        expect(resolve(lines[0], 17)).toBeUndefined()
        expect(resolve(lines[1], 1)).toBeUndefined()
        expect(resolve(lines[1], 2)?.source).toBe("../src/core/a.ts")
        expect(resolve(lines[1], 7)).toMatchObject({
            source: "../src/core/b.ts",
            originalLine: 5,
            originalColumn: 2,
            name: "beta",
        })
    })

    it("is idempotent", () => {
        const once = filterSourceMap(filteredSampleMap())
        const twice = filterSourceMap(once.map)

        expect(twice.map).toEqual(once.map)
        expect(twice.stats.keptSegments).toBe(once.stats.keptSegments)
        expect(twice.stats.droppedSegments).toBe(0)
    })
})

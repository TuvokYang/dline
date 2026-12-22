import fs from "node:fs"

const BASE64_DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const BASE64_VALUES = new Map([...BASE64_DIGITS].map((digit, index) => [digit, index]))
const CONTINUATION_BIT = 32
const DIGIT_MASK = 31
const PROJECT_SOURCE_PREFIX = "../src/"

/**
 * Source map sources are relative to the map file in its output directory. Every
 * project source lives under `src/`, one level above the output directory, while
 * bundled dependencies are reported as `node_modules`, webpack modules, or remote
 * URLs.
 */
export function isProjectSource(source) {
    return typeof source === "string" && source.startsWith(PROJECT_SOURCE_PREFIX)
}

function decodeSegment(segment) {
    const values = []
    let value = 0
    let shift = 0

    for (const char of segment) {
        const digit = BASE64_VALUES.get(char)
        if (digit === undefined) {
            throw new Error(`Invalid source map VLQ digit "${char}"`)
        }
        value += (digit & DIGIT_MASK) * 2 ** shift
        if ((digit & CONTINUATION_BIT) !== 0) {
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

function encodeVlq(value) {
    let remaining = value < 0 ? -value * 2 + 1 : value * 2
    let encoded = ""

    do {
        let digit = remaining % 32
        remaining = Math.floor(remaining / 32)
        if (remaining > 0) {
            digit |= CONTINUATION_BIT
        }
        encoded += BASE64_DIGITS[digit]
    } while (remaining > 0)

    return encoded
}

/**
 * Drop every mapping that points outside the project's own source files.
 *
 * The debugger walks generated mappings synchronously when it translates source
 * locations, so dependency mappings from a bundled extension make that lookup
 * multiple seconds long. Keeping the project mappings preserves source-level
 * debugging while removing the dependency share of the map.
 *
 * Kept segments are re-encoded with compacted source and name indexes. A dropped
 * run of mappings is terminated with a generated-column-only segment so lookups
 * inside dependency code resolve to no source instead of the preceding project
 * file.
 */
export function filterSourceMap(map, keepSource = isProjectSource) {
    const sources = Array.isArray(map.sources) ? map.sources : []
    const sourceRemap = new Array(sources.length).fill(-1)
    const keptSourceIndexes = []
    for (let index = 0; index < sources.length; index++) {
        if (keepSource(sources[index])) {
            sourceRemap[index] = keptSourceIndexes.length
            keptSourceIndexes.push(index)
        }
    }

    const names = Array.isArray(map.names) ? map.names : []
    const keptNames = []
    const nameRemap = new Map()
    const compactName = (nameIndex) => {
        let compacted = nameRemap.get(nameIndex)
        if (compacted === undefined) {
            compacted = keptNames.length
            nameRemap.set(nameIndex, compacted)
            keptNames.push(names[nameIndex])
        }
        return compacted
    }

    let inputSource = 0
    let inputLine = 0
    let inputColumn = 0
    let inputName = 0
    let outputSource = 0
    let outputLine = 0
    let outputColumn = 0
    let outputName = 0

    let lastEmittedWasMapped = false
    let keptSegments = 0
    let droppedSegments = 0
    const outputLines = []

    for (const line of String(map.mappings ?? "").split(";")) {
        let inputGeneratedColumn = 0
        let outputGeneratedColumn = 0
        let pendingUnmappedColumn
        const outputSegments = []

        const emitUnmapped = (generatedColumn) => {
            outputSegments.push(encodeVlq(generatedColumn - outputGeneratedColumn))
            outputGeneratedColumn = generatedColumn
            lastEmittedWasMapped = false
        }

        for (const rawSegment of line.split(",")) {
            if (rawSegment === "") continue

            const decoded = decodeSegment(rawSegment)
            inputGeneratedColumn += decoded[0]

            if (decoded.length === 1) {
                if (pendingUnmappedColumn !== undefined && pendingUnmappedColumn < inputGeneratedColumn) {
                    emitUnmapped(pendingUnmappedColumn)
                }
                pendingUnmappedColumn = undefined
                emitUnmapped(inputGeneratedColumn)
                continue
            }
            if (decoded.length < 4) {
                throw new Error(`Unsupported source map segment with ${decoded.length} fields`)
            }

            inputSource += decoded[1]
            inputLine += decoded[2]
            inputColumn += decoded[3]
            const hasName = decoded.length >= 5
            if (hasName) {
                inputName += decoded[4]
            }

            const mappedSource = sourceRemap[inputSource]
            if (mappedSource === undefined || mappedSource < 0) {
                droppedSegments++
                if (lastEmittedWasMapped && pendingUnmappedColumn === undefined) {
                    pendingUnmappedColumn = inputGeneratedColumn
                }
                continue
            }

            if (pendingUnmappedColumn !== undefined) {
                if (pendingUnmappedColumn < inputGeneratedColumn) {
                    emitUnmapped(pendingUnmappedColumn)
                }
                pendingUnmappedColumn = undefined
            }

            let encoded = encodeVlq(inputGeneratedColumn - outputGeneratedColumn)
            encoded += encodeVlq(mappedSource - outputSource)
            encoded += encodeVlq(inputLine - outputLine)
            encoded += encodeVlq(inputColumn - outputColumn)
            outputGeneratedColumn = inputGeneratedColumn
            outputSource = mappedSource
            outputLine = inputLine
            outputColumn = inputColumn
            if (hasName) {
                const compactedName = compactName(inputName)
                encoded += encodeVlq(compactedName - outputName)
                outputName = compactedName
            }
            outputSegments.push(encoded)
            keptSegments++
            lastEmittedWasMapped = true
        }

        if (pendingUnmappedColumn !== undefined) {
            emitUnmapped(pendingUnmappedColumn)
        }
        outputLines.push(outputSegments.join(","))
    }

    const filtered = {
        ...map,
        sources: keptSourceIndexes.map((index) => sources[index]),
        names: keptNames,
        mappings: outputLines.join(";"),
    }
    if (Array.isArray(map.sourcesContent)) {
        filtered.sourcesContent = keptSourceIndexes.map((index) => map.sourcesContent[index])
    }

    return {
        map: filtered,
        stats: {
            sourcesBefore: sources.length,
            sourcesAfter: keptSourceIndexes.length,
            mappingsBytesBefore: Buffer.byteLength(map.mappings ?? "", "utf8"),
            mappingsBytesAfter: Buffer.byteLength(filtered.mappings, "utf8"),
            keptSegments,
            droppedSegments,
        },
    }
}

/**
 * Rewrite one emitted `.map` file in place with only project source mappings.
 */
export function filterSourceMapFile(mapPath, keepSource = isProjectSource) {
    const map = JSON.parse(fs.readFileSync(mapPath, "utf8"))
    const { map: filtered, stats } = filterSourceMap(map, keepSource)
    fs.writeFileSync(mapPath, JSON.stringify(filtered))
    return stats
}

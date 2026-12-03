/**
 * Derives the equality identity of an already-serialized state snapshot.
 *
 * A full push needs two strings from one snapshot: the wire JSON the Webview
 * parses, and an identity that ignores the top-level `stateRevision` so a
 * republished but unchanged snapshot can be dropped. Serializing the snapshot
 * twice walks every field twice, including the large ones that dominate the
 * main-thread cost of a push, so the identity is instead cut out of the string
 * that was already produced.
 *
 * Only the value of the root object's own `stateRevision` member is replaced.
 * Everything else is copied byte for byte, so key order, omitted `undefined`
 * fields and escaped text keep their exact serialized form, and a nested
 * `stateRevision` stays part of the identity. The replacement is located by
 * walking the JSON structure, not by searching its text: a payload containing
 * the text `"stateRevision":` inside a string must not be rewritten.
 */

/** Constant the ignored revision is normalized to before the strings are compared. */
const IGNORED_REVISION = 0

/**
 * Returns `stateJson` with the root object's `stateRevision` value normalized.
 *
 * @param stateJson Output of `JSON.stringify` for the state being delivered.
 */
export function stateIdentityFromJson(stateJson: string): string {
    const value = findRootMemberValue(stateJson, "stateRevision")
    if (!value || !isNumberLiteral(stateJson.slice(value.start, value.end))) {
        // Nothing to ignore: the payload is already its own identity.
        return stateJson
    }
    return `${stateJson.slice(0, value.start)}${IGNORED_REVISION}${stateJson.slice(value.end)}`
}

/**
 * Span of a root member's serialized value, or `undefined` when the root object
 * has no such member.
 *
 * Only the root object is enumerated; containers nested in it are skipped as a
 * whole, so their members — including a nested `stateRevision` — are never
 * candidates.
 */
function findRootMemberValue(json: string, member: string): { start: number; end: number } | undefined {
    if (json[0] !== "{") {
        return undefined
    }
    const memberKey = JSON.stringify(member)
    let index = 1
    while (index < json.length) {
        const char = json[index]
        if (char === ",") {
            index++
            continue
        }
        if (char !== '"') {
            // End of the root object, or not the shape `JSON.stringify` produces.
            return undefined
        }
        const keyEnd = skipString(json, index)
        const isMember = json.slice(index, keyEnd) === memberKey
        if (json[keyEnd] !== ":") {
            return undefined
        }
        const valueStart = keyEnd + 1
        const valueEnd = skipValue(json, valueStart)
        if (isMember) {
            return { start: valueStart, end: valueEnd }
        }
        index = valueEnd
    }
    return undefined
}

/** Index just past the string literal that opens at `start`. */
function skipString(json: string, start: number): number {
    let index = start + 1
    while (index < json.length) {
        const char = json[index]
        if (char === "\\") {
            index += 2
            continue
        }
        index++
        if (char === '"') {
            break
        }
    }
    return index
}

/** Index just past the value that opens at `start`. */
function skipValue(json: string, start: number): number {
    const first = json[start]
    if (first === '"') {
        return skipString(json, start)
    }
    if (first !== "{" && first !== "[") {
        let index = start
        while (index < json.length && !isValueTerminator(json[index])) {
            index++
        }
        return index
    }

    let depth = 0
    let index = start
    while (index < json.length) {
        const char = json[index]
        if (char === '"') {
            index = skipString(json, index)
            continue
        }
        if (char === "{" || char === "[") {
            depth++
        } else if (char === "}" || char === "]") {
            depth--
            if (depth === 0) {
                return index + 1
            }
        }
        index++
    }
    return index
}

function isValueTerminator(char: string | undefined): boolean {
    return char === "," || char === "}" || char === "]"
}

function isNumberLiteral(literal: string): boolean {
    return /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(literal)
}

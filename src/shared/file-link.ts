/**
 * Shared local file-link parser used by both Webview Markdown rendering and
 * extension-host link resolution.
 */

const BIDI_CONTROL_REGEX = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/**
 * Prefix of a local absolute path: a Windows drive letter, a UNC share, or a
 * POSIX root. A protocol-relative `//host/path` is intentionally excluded because
 * it represents a network URL rather than a local file path.
 */
const ABSOLUTE_PATH_PATTERN = /^(?:[a-zA-Z]:[\\/]|\\\\|\/)/

const FILE_URI_PREFIX = /^file:/i
const LINE_FRAGMENT_PATTERN = /^#L(\d+)(?:(?:C|:)(\d+))?(?:-L?\d+(?:(?:C|:)\d+)?)?$/i
const TRAILING_LINE_FRAGMENT = /^(.+)#L(\d+)(?:(?:C|:)(\d+))?(?:-L?\d+(?:(?:C|:)\d+)?)?$/i
const LINE_AND_COLUMN_SUFFIX = /^(.+):(\d+):(\d+)$/
const LINE_SUFFIX = /^(.+):(\d+)$/

export interface LocalFileLinkTarget {
    /** Decoded file path with any line/column suffix removed. */
    path: string
    /** 1-based line number from `:line`, `:line:col`, or `#L<line>...`. */
    line?: number
    /** 1-based column number when provided (`:line:col` or `#L<line>C<col>`). */
    column?: number
}

export function stripBidiControls(value: string): string {
    return value.replace(BIDI_CONTROL_REGEX, "")
}

export function normalizeLocalPath(value: string): string {
    let decoded = value
    try {
        decoded = decodeURI(value)
    } catch {
        // Preserve malformed URI text so opening fails cleanly at the file-service boundary.
    }
    return stripBidiControls(decoded).trim()
}

function decodeUriPathname(pathname: string): string {
    return pathname
        .split("/")
        .map((segment) => {
            try {
                return decodeURIComponent(segment)
            } catch {
                return segment
            }
        })
        .join("/")
}

function splitColonLineSuffix(value: string): LocalFileLinkTarget {
    const withColumn = LINE_AND_COLUMN_SUFFIX.exec(value)
    if (withColumn) {
        const [, path, line, column] = withColumn
        return {
            path,
            line: Number.parseInt(line, 10),
            column: Number.parseInt(column, 10),
        }
    }

    const withLine = LINE_SUFFIX.exec(value)
    if (withLine) {
        const [, path, line] = withLine
        return {
            path,
            line: Number.parseInt(line, 10),
        }
    }

    return { path: value }
}

/**
 * Strips a trailing GitHub/VS Code line fragment (`#L104`, `#L66-L105`,
 * `#L66C10`, `#L66:10`) or colon suffix (`:104`, `:104:7`) from a path.
 */
export function splitFileLineSuffix(value: string): LocalFileLinkTarget {
    const fragmentMatch = TRAILING_LINE_FRAGMENT.exec(value)
    if (fragmentMatch) {
        const [, path, line, column] = fragmentMatch
        return {
            path,
            line: Number.parseInt(line, 10),
            ...(column !== undefined ? { column: Number.parseInt(column, 10) } : {}),
        }
    }

    return splitColonLineSuffix(value)
}

/**
 * Parses a `file://` URI into a local absolute path and optional 1-based line.
 *
 * Supports Windows drive URIs (`file:///e:/...`, `file:///e%3A/...`,
 * `file://localhost/e:/...`), POSIX URIs (`file:///Users/...`), and UNC URIs
 * (`file://server/share/...`, `file:////server/share/...`), along with `#L`
 * fragments or trailing `:line[:col]` suffixes.
 */
export function parseFileUri(value: string): LocalFileLinkTarget | undefined {
    const cleaned = stripBidiControls(value).trim()
    if (!FILE_URI_PREFIX.test(cleaned)) {
        return undefined
    }

    let url: URL
    try {
        url = new URL(cleaned)
    } catch {
        return undefined
    }

    if (url.protocol !== "file:") {
        return undefined
    }

    const decodedPathname = decodeUriPathname(url.pathname)
    const host = url.hostname
    let localPath: string

    if (host && host.toLowerCase() !== "localhost") {
        let decodedHost = host
        try {
            decodedHost = decodeURIComponent(host)
        } catch {
            // Keep raw host when not percent-encoded.
        }
        if (/^[a-zA-Z]:$/.test(decodedHost) && decodedPathname.startsWith("/") && decodedPathname.length > 1) {
            // Tolerates two-slash Windows drive URIs with an encoded colon (e.g. file://e%3A/foo.ts).
            localPath = `${decodedHost}${decodedPathname}`
        } else {
            if (!decodedPathname || decodedPathname === "/") {
                return undefined
            }
            localPath = `\\\\${decodedHost}${decodedPathname.replace(/\//g, "\\")}`
        }
    } else if (/^\/[a-zA-Z]:[\\/].+/.test(decodedPathname)) {
        localPath = decodedPathname.slice(1)
    } else if (/^\/\/[^/]+\/.+/.test(decodedPathname)) {
        localPath = decodedPathname.replace(/\//g, "\\")
    } else if (decodedPathname.startsWith("/") && decodedPathname.length > 1 && !decodedPathname.startsWith("//")) {
        localPath = decodedPathname
    } else {
        return undefined
    }

    if (url.hash) {
        const fragmentMatch = LINE_FRAGMENT_PATTERN.exec(url.hash)
        if (fragmentMatch) {
            const [, line, column] = fragmentMatch
            return {
                path: localPath,
                line: Number.parseInt(line, 10),
                ...(column !== undefined ? { column: Number.parseInt(column, 10) } : {}),
            }
        }
        return { path: localPath }
    }

    const parsed = splitColonLineSuffix(localPath)
    if (!ABSOLUTE_PATH_PATTERN.test(parsed.path)) {
        return { path: localPath }
    }
    return parsed
}

/**
 * Parses an absolute local file link from either a `file://` URI or a raw
 * OS absolute path (Windows drive, UNC share, or POSIX root).
 */
export function parseAbsoluteLocalLink(value: string): LocalFileLinkTarget | undefined {
    const cleaned = stripBidiControls(value).trim()
    if (!cleaned) {
        return undefined
    }

    if (FILE_URI_PREFIX.test(cleaned)) {
        return parseFileUri(cleaned)
    }

    const decoded = normalizeLocalPath(cleaned)
    if (!ABSOLUTE_PATH_PATTERN.test(decoded) || decoded.startsWith("//")) {
        return undefined
    }

    const parsed = splitFileLineSuffix(decoded)
    if (!ABSOLUTE_PATH_PATTERN.test(parsed.path)) {
        return undefined
    }
    return parsed
}

export function formatLocalFileLinkTarget(link: LocalFileLinkTarget): string {
    return link.line ? `${link.path}:${link.line}` : link.path
}

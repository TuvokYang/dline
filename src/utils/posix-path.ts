export function toPosixPath(path: string): string {
    // Changing the separators in a Windows extended-length path breaks its special syntax.
    return path.startsWith("\\\\?\\") ? path : path.replace(/\\/g, "/")
}

declare global {
    interface String {
        toPosix(): string
    }
}

String.prototype.toPosix = function (this: string): string {
    return toPosixPath(this)
}

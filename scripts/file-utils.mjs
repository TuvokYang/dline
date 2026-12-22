import * as fs from "fs/promises"
import * as path from "path"
/**
 * Write `content` to `filePath` only when it differs from what is already on disk.
 *
 * Generated files are re-emitted on every proto build. Skipping an unchanged
 * write keeps its mtime stable, so file watchers (esbuild, Vite, VS Code's
 * extension reload watcher) do not treat an identical regeneration as a change.
 * Returns whether the file was written.
 */
export async function writeFileWithMkdirs(filePath, content) {
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    const next = Buffer.isBuffer(content) ? content : Buffer.from(content)
    try {
        const existing = await fs.readFile(filePath)
        if (existing.equals(next)) {
            return false
        }
    } catch (error) {
        if (error.code !== "ENOENT") throw error
    }
    await fs.writeFile(filePath, content)
    return true
}

export async function rmrf(path) {
    await fs.rm(path, { force: true, recursive: true })
}

/**
 * Remove an empty dir, do nothing if the directory doesn't exist or is not empty.
 */
export async function rmdir(path) {
    try {
        await fs.rmdir(path)
    } catch (error) {
        if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT") {
            // Only re-throw if it's not "not empty" or "doesn't exist"
            throw error
        }
    }
}

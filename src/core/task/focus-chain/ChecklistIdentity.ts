import { randomUUID } from "node:crypto"
import type { TodoItem, TodoList } from "@core/storage/activities/TodoRecords"
import { parseFocusChainItem } from "@shared/focus-chain-utils"

const marker = /\s*<!-- dline-item: ([a-f0-9-]{36}) -->\s*$/

export function stripIdentity(line: string): string {
    return line.replace(marker, "")
}

export function itemLines(markdown: string) {
    return markdown.split(/\r?\n/).flatMap((line) => {
        const item = parseFocusChainItem(stripIdentity(line).trim())
        return item ? [{ ...item, id: marker.exec(line)?.[1] }] : []
    })
}

export function identifiedMarkdown(markdown: string, list: TodoList): string {
    let index = 0
    return markdown
        .split("\n")
        .map((line) => {
            const clean = stripIdentity(line)
            if (!parseFocusChainItem(clean.trim())) return line
            const item = list.items[index++]
            if (!item) throw new Error("Invalid TODO document identity")
            return `${clean.trimEnd()} <!-- dline-item: ${item.id} -->${line.endsWith("\r") ? "\r" : ""}`
        })
        .join("\n")
}

/** Only the local editor may carry IDs. Match unchanged states before transitions. */
export function matchItems(previous: TodoItem[], markdown: string, local = false): (TodoItem | undefined)[] {
    const lines = itemLines(markdown)
    const available = new Map(previous.map((item) => [item.id, item]))
    const matched: (TodoItem | undefined)[] = lines.map(() => undefined)
    const take = (index: number, item: TodoItem) => {
        available.delete(item.id)
        matched[index] = item
    }
    if (local) {
        const seen = new Map<string, number>()
        for (const { id } of lines) if (id) seen.set(id, (seen.get(id) ?? 0) + 1)
        lines.forEach(({ id }, index) => {
            const prior = id && available.get(id)
            if (prior && seen.get(prior.id) === 1) take(index, prior)
        })
    }
    for (const sameState of [true, false]) {
        const buckets = new Map<string, TodoItem[]>()
        const key = (item: Pick<TodoItem, "text" | "checked">) => `${sameState ? item.checked : ""}:${item.text}`
        for (const item of available.values()) {
            const id = key(item)
            const bucket = buckets.get(id) ?? []
            bucket.push(item)
            buckets.set(id, bucket)
        }
        lines.forEach((line, index) => {
            if (matched[index]) return
            const item = buckets.get(key(line))?.shift()
            if (item) take(index, item)
        })
    }
    return matched
}

export function createItem(text: string, checked: boolean, createdAt?: number): TodoItem {
    return { id: randomUUID(), text, checked, ...(createdAt === undefined ? {} : { createdAt }) }
}

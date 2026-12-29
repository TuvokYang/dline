import { Logger } from "@/shared/services/Logger"
import { READY, type ShellLaunch, type ShellStandby, type StandbyKind, standbyKind, startStandby } from "./ShellStandby"

const STANDBY_COUNT = 3
const START_TIMEOUT_MS = 15_000
const RETRY_DELAYS = [250, 1_000, 5_000]

interface Slot extends ShellStandby {
    ready: boolean
    detach(): void
    closed: Promise<void>
}

/** One host-wide inventory. A borrowed process becomes exclusively command-owned and never returns. */
export class BackgroundShellPool {
    private readonly owners = new Map<symbol, StandbyKind>()
    private readonly slots = new Set<Slot>()
    private readonly retiring = new Set<Promise<void>>()
    private scheduled?: NodeJS.Immediate
    private retry?: NodeJS.Timeout
    private failures = 0
    private disposed = false

    constructor(private readonly start: typeof startStandby = startStandby) {}

    configure(owner: symbol, shell: string | undefined, enabled: boolean): void {
        if (this.disposed) return
        const kind = enabled ? standbyKind(shell) : undefined
        if (this.owners.get(owner) === kind) return
        if (kind) this.owners.set(owner, kind)
        else this.owners.delete(owner)
        this.reconcile()
    }

    async release(owner: symbol): Promise<void> {
        this.configure(owner, undefined, false)
        await Promise.all(this.retiring)
    }

    async dispose(): Promise<void> {
        this.disposed = true
        this.owners.clear()
        this.reconcile()
        await Promise.all(this.retiring)
    }

    readyPids(): number[] {
        return [...this.slots].flatMap((slot) => (slot.ready && slot.child.pid ? [slot.child.pid] : []))
    }

    /** Select and remove in one synchronous step. No writes or execution before handoff. */
    take(owner: symbol, launch: ShellLaunch) {
        const kind = standbyKind(launch.shell)
        if (this.owners.get(owner) !== kind) return undefined
        for (const slot of this.slots) {
            const { child } = slot
            if (!slot.ready || slot.kind !== kind) continue
            if (child.exitCode !== null || child.signalCode !== null || child.killed || !child.stdin.writable) {
                this.retire(slot)
                this.schedule()
                continue
            }
            const frame = slot.frame(launch)
            if (!frame) return undefined
            this.slots.delete(slot)
            slot.detach()
            this.failures = 0
            this.schedule()
            Logger.debug(`[BackgroundPool] operation=take pid=${child.pid} ready=${this.readyPids().length}`)
            return { child, frame }
        }
        return undefined
    }

    // At most three spares even with many tasks. Different Windows shell kinds
    // share the inventory; workspace data is never stored in it.
    private targets(): StandbyKind[] {
        const kinds = [...new Set(this.owners.values())]
        return kinds.length ? Array.from({ length: STANDBY_COUNT }, (_, i) => kinds[i % kinds.length]) : []
    }

    private reconcile(): void {
        const wanted = this.targets()
        for (const slot of this.slots) {
            const index = wanted.indexOf(slot.kind)
            if (index === -1) this.retire(slot)
            else wanted.splice(index, 1)
        }
        if (!this.owners.size) {
            if (this.scheduled) clearImmediate(this.scheduled)
            clearTimeout(this.retry)
            this.scheduled = undefined
            this.retry = undefined
            this.failures = 0
        } else if (wanted.length) this.schedule()
    }

    private schedule(): void {
        if (this.scheduled || this.retry || !this.owners.size || this.failures > RETRY_DELAYS.length) return
        this.scheduled = setImmediate(() => {
            this.scheduled = undefined
            const wanted = this.targets()
            for (const slot of this.slots) wanted.splice(wanted.indexOf(slot.kind), 1)
            for (const kind of wanted) {
                try {
                    this.prepare(this.start(kind))
                } catch {
                    this.failed()
                    break
                }
            }
        })
    }

    private prepare(standby: ShellStandby): void {
        const { child } = standby
        let prefix = ""
        const fail = () => {
            if (!this.slots.has(slot)) return
            this.retire(slot)
            this.failed()
        }
        const receive = (data: Buffer) => {
            prefix += data.toString("utf8")
            if (!READY.startsWith(prefix)) return fail()
            if (prefix !== READY) return
            clearTimeout(timer)
            slot.ready = true
            Logger.debug(`[BackgroundPool] operation=ready pid=${child.pid} ready=${this.readyPids().length}`)
        }
        const timer = setTimeout(fail, START_TIMEOUT_MS)
        timer.unref()
        const slot: Slot = {
            ...standby,
            ready: false,
            closed: new Promise<void>((resolve) => child.once("close", () => resolve())),
            detach() {
                clearTimeout(timer)
                child.stdout.off("data", receive)
                child.stderr.off("data", fail)
                child.stdin.off("error", fail)
                child.off("error", fail)
                child.off("close", fail)
            },
        }
        this.slots.add(slot)
        child.stdout.on("data", receive)
        child.stderr.on("data", fail)
        child.stdin.on("error", fail)
        child.on("error", fail)
        child.once("close", fail)
    }

    private retire(slot: Slot): void {
        if (!this.slots.delete(slot)) return
        const { child, closed } = slot
        // Keep error listeners until close, including ENOENT and broken boot pipes.
        this.retiring.add(closed)
        void closed.then(() => {
            slot.detach()
            this.retiring.delete(closed)
        })
        child.stdin.destroy()
        if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    }

    private failed(): void {
        if (!this.owners.size || this.retry) return
        const delay = RETRY_DELAYS[this.failures++]
        Logger.debug(`[BackgroundPool] Standby unavailable; retry=${delay !== undefined}`)
        if (delay === undefined) return
        this.retry = setTimeout(() => {
            this.retry = undefined
            this.schedule()
        }, delay)
        this.retry.unref()
    }
}

import { telemetryService } from "@/services/telemetry"
import type { TelemetryProviderRegistration } from "@/services/telemetry/providers/capabilities"
import { adaptLegacyTelemetryProvider } from "@/services/telemetry/providers/LegacyTelemetryProviderAdapter"
import { OpenTelemetryClientProvider } from "@/services/telemetry/providers/opentelemetry/OpenTelemetryClientProvider"
import { OpenTelemetryTelemetryProvider } from "@/services/telemetry/providers/opentelemetry/OpenTelemetryTelemetryProvider"
import type { TelemetryService } from "@/services/telemetry/TelemetryService"
import { fetch } from "@/shared/net"
import type { OpenTelemetryClientValidConfig } from "@/shared/services/config/otel-config"
import { Logger } from "@/shared/services/Logger"
import { isHttpProtocol, replayLocalJournal, signalEndpoint } from "./RemoteOtelJournalReplay"

export { organizationMayReceive } from "./RemoteOtelJournalReplay"

export const REMOTE_CONFIG_OTEL_PROVIDER_ID = "OpenTelemetryRemoteConfiguredProvider"

const PROBE_TIMEOUT_MS = 3_000
const HEALTHY_PROBE_INTERVAL_MS = 15_000
const INITIAL_BACKOFF_MS = 5_000
const MAX_BACKOFF_MS = 5 * 60_000
const REPLAY_TIMEOUT_MS = 5_000
const REPLAY_INTERVAL_MS = 5_000
const REPLAY_INITIAL_BACKOFF_MS = 5_000
const REPLAY_MAX_BACKOFF_MS = 5 * 60_000

type TelemetryProviderPort = Pick<TelemetryService, "addProvider" | "removeProvider" | "isEnabled">
type TelemetryProviderSource = TelemetryProviderPort | (() => TelemetryProviderPort)
type RemoteOtelProviderFactory = (config: OpenTelemetryClientValidConfig) => Promise<TelemetryProviderRegistration | undefined>
type RemoteOtelProbe = (config: OpenTelemetryClientValidConfig, signal: AbortSignal) => Promise<void>
type RemoteOtelReplay = (config: OpenTelemetryClientValidConfig, signal: AbortSignal) => Promise<void>

export interface RemoteOtelProviderReconcilerOptions {
    readonly probe?: RemoteOtelProbe
    readonly replay?: RemoteOtelReplay
    readonly probeTimeoutMs?: number
    readonly healthyProbeIntervalMs?: number
    readonly initialBackoffMs?: number
    readonly maxBackoffMs?: number
    readonly replayTimeoutMs?: number
    readonly replayIntervalMs?: number
    readonly replayInitialBackoffMs?: number
    readonly replayMaxBackoffMs?: number
}

/**
 * Supervises the optional organization collector without joining it to product work.
 *
 * The live route and the local journal replay are two independent lives: a probe
 * decides whether the organization collector is reachable and attaches the route,
 * while replay drains the local journal on its own timer. A failing or hanging
 * replay therefore never gates, detaches or slows a healthy live route.
 */
export class RemoteOtelProviderReconciler {
    private generation = 0
    private timer: ReturnType<typeof setTimeout> | undefined
    private inFlight: Promise<void> | undefined
    private abort: AbortController | undefined
    private replayTimer: ReturnType<typeof setTimeout> | undefined
    private replayInFlight: Promise<void> | undefined
    private replayAbort: AbortController | undefined
    private config: OpenTelemetryClientValidConfig | undefined
    private backoffMs: number
    private replayBackoffMs: number
    private routeAttached = false
    private readonly probe: RemoteOtelProbe
    private readonly replay: RemoteOtelReplay
    private readonly probeTimeoutMs: number
    private readonly healthyProbeIntervalMs: number
    private readonly initialBackoffMs: number
    private readonly maxBackoffMs: number
    private readonly replayTimeoutMs: number
    private readonly replayIntervalMs: number
    private readonly replayInitialBackoffMs: number
    private readonly replayMaxBackoffMs: number

    constructor(
        private readonly telemetrySource: TelemetryProviderSource,
        private readonly createProvider: RemoteOtelProviderFactory = createRemoteOtelProvider,
        options: RemoteOtelProviderReconcilerOptions = {},
    ) {
        this.probe = options.probe ?? probeRemoteCollector
        this.replay = options.replay ?? replayLocalJournal
        this.probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS
        this.healthyProbeIntervalMs = options.healthyProbeIntervalMs ?? HEALTHY_PROBE_INTERVAL_MS
        this.initialBackoffMs = options.initialBackoffMs ?? INITIAL_BACKOFF_MS
        this.backoffMs = this.initialBackoffMs
        this.maxBackoffMs = options.maxBackoffMs ?? MAX_BACKOFF_MS
        this.replayTimeoutMs = options.replayTimeoutMs ?? REPLAY_TIMEOUT_MS
        this.replayIntervalMs = options.replayIntervalMs ?? REPLAY_INTERVAL_MS
        this.replayInitialBackoffMs = options.replayInitialBackoffMs ?? REPLAY_INITIAL_BACKOFF_MS
        this.replayBackoffMs = this.replayInitialBackoffMs
        this.replayMaxBackoffMs = options.replayMaxBackoffMs ?? REPLAY_MAX_BACKOFF_MS
    }

    reconcile(config: OpenTelemetryClientValidConfig | undefined): void {
        this.stopCurrentRoute()
        this.config = config
        this.backoffMs = this.initialBackoffMs
        this.replayBackoffMs = this.replayInitialBackoffMs
        const generation = ++this.generation
        if (!config || !this.telemetry().isEnabled()) return
        this.schedule(0, generation)
    }

    clear(): void {
        this.config = undefined
        this.stopCurrentRoute()
        this.generation++
    }

    private schedule(delayMs: number, generation: number): void {
        this.timer = setTimeout(() => {
            this.timer = undefined
            void this.runProbe(generation)
        }, delayMs)
        this.timer.unref?.()
    }

    private runProbe(generation: number): Promise<void> {
        if (this.inFlight) {
            return this.inFlight.finally(() => {
                if (generation === this.generation && this.config && !this.timer && this.telemetry().isEnabled()) {
                    this.schedule(0, generation)
                }
            })
        }
        const config = this.config
        if (!config || generation !== this.generation) return Promise.resolve()
        if (!this.telemetry().isEnabled()) {
            this.detachRoute()
            return Promise.resolve()
        }
        const abort = new AbortController()
        this.abort = abort
        const timeout = setTimeout(() => abort.abort(), this.probeTimeoutMs)
        timeout.unref?.()
        this.inFlight = (async () => {
            try {
                await this.probe(config, abort.signal)
                if (generation !== this.generation || abort.signal.aborted || !this.telemetry().isEnabled()) return
                // The route is attached before any replay: history never gates live delivery.
                if (!this.routeAttached) await this.attachRoute(config, generation)
                if (generation !== this.generation || abort.signal.aborted) return
                this.backoffMs = this.initialBackoffMs
                this.schedule(this.healthyProbeIntervalMs, generation)
                this.ensureReplay(generation)
            } catch (error) {
                if (generation !== this.generation) return
                this.detachRoute()
                Logger.warn("[RemoteConfig] OTEL collector unavailable; remote route suppressed", error)
                const delay = this.backoffMs
                this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs)
                this.schedule(delay, generation)
            } finally {
                clearTimeout(timeout)
                if (this.abort === abort) this.abort = undefined
                this.inFlight = undefined
            }
        })()
        return this.inFlight
    }

    /**
     * Builds and registers the live route. A construction failure is a probe
     * failure: the half-built provider is disposed and the caller backs off.
     */
    private async attachRoute(config: OpenTelemetryClientValidConfig, generation: number): Promise<void> {
        const registration = await this.createProvider(config)
        if (!registration || generation !== this.generation || !this.telemetry().isEnabled()) {
            await registration?.base.dispose().catch(() => undefined)
            return
        }
        this.telemetry().addProvider(registration)
        this.routeAttached = true
    }

    /**
     * Starts replay at once if it is idle. A scheduled or in-flight cycle keeps its
     * own cadence, so a healthy probe never restarts or stacks replay work.
     */
    private ensureReplay(generation: number): void {
        if (this.replayTimer || this.replayInFlight) return
        void this.runReplay(generation)
    }

    private scheduleReplay(delayMs: number, generation: number): void {
        if (this.replayTimer) clearTimeout(this.replayTimer)
        this.replayTimer = setTimeout(() => {
            this.replayTimer = undefined
            void this.runReplay(generation)
        }, delayMs)
        this.replayTimer.unref?.()
    }

    private runReplay(generation: number): Promise<void> {
        if (this.replayInFlight) return this.replayInFlight
        const config = this.config
        if (!config || generation !== this.generation) return Promise.resolve()
        if (!this.telemetry().isEnabled() || !this.routeAttached) return Promise.resolve()
        const abort = new AbortController()
        this.replayAbort = abort
        const timeout = setTimeout(() => abort.abort(), this.replayTimeoutMs)
        timeout.unref?.()
        this.replayInFlight = (async () => {
            try {
                await this.replay(config, abort.signal)
                if (generation !== this.generation) return
                this.replayBackoffMs = this.replayInitialBackoffMs
                this.scheduleReplay(this.replayIntervalMs, generation)
            } catch (error) {
                // A replay failure backs off replay only: the live route stays attached.
                if (generation !== this.generation || this.replayAbort !== abort) return
                Logger.warn("[RemoteConfig] OTEL journal replay failed; retrying with backoff", error)
                const delay = this.replayBackoffMs
                this.replayBackoffMs = Math.min(this.replayBackoffMs * 2, this.replayMaxBackoffMs)
                this.scheduleReplay(delay, generation)
            } finally {
                clearTimeout(timeout)
                if (this.replayAbort === abort) this.replayAbort = undefined
                this.replayInFlight = undefined
            }
        })()
        return this.replayInFlight
    }

    private stopReplay(): void {
        if (this.replayTimer) clearTimeout(this.replayTimer)
        this.replayTimer = undefined
        const abort = this.replayAbort
        // Clearing the identity first makes an aborted cycle exit without rescheduling.
        this.replayAbort = undefined
        abort?.abort()
    }

    private stopCurrentRoute(): void {
        if (this.timer) clearTimeout(this.timer)
        this.timer = undefined
        this.abort?.abort()
        this.abort = undefined
        this.stopReplay()
        // Only an attached route is removed, so a reconcile without one leaves the
        // transport untouched instead of emitting a spurious removal.
        if (this.routeAttached) this.detachRoute()
    }

    private detachRoute(): void {
        this.telemetry().removeProvider(REMOTE_CONFIG_OTEL_PROVIDER_ID)
        this.routeAttached = false
    }

    private telemetry(): TelemetryProviderPort {
        return typeof this.telemetrySource === "function" ? this.telemetrySource() : this.telemetrySource
    }
}

async function createRemoteOtelProvider(
    config: OpenTelemetryClientValidConfig,
): Promise<TelemetryProviderRegistration | undefined> {
    const client = new OpenTelemetryClientProvider(config)
    if (!client.meterProvider && !client.loggerProvider) {
        await client.dispose()
        return undefined
    }
    try {
        const provider = await new OpenTelemetryTelemetryProvider(client.meterProvider, client.loggerProvider, {
            name: REMOTE_CONFIG_OTEL_PROVIDER_ID,
            owner: client,
        }).initialize()
        return adaptLegacyTelemetryProvider(provider, {
            sink: { kind: "remote", origin: "organization", channels: ["usage"] },
        })
    } catch (error) {
        await client.dispose().catch(() => undefined)
        throw error
    }
}

async function probeRemoteCollector(config: OpenTelemetryClientValidConfig, signal: AbortSignal): Promise<void> {
    const endpoint = signalEndpoint(config, "usage")
    if (!endpoint || !isHttpProtocol(config)) return
    const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", ...(config.otlpHeaders ?? {}) },
        body: JSON.stringify({ resourceLogs: [] }),
        signal,
    })
    await response.body?.cancel().catch(() => undefined)
    if (response.status >= 500) throw new Error(`Collector probe failed with HTTP ${response.status}`)
}

export const remoteOtelProviderReconciler = new RemoteOtelProviderReconciler(() => telemetryService)

import path from "node:path"
import { BoundedJournalReplay } from "@/core/storage/remote-config/RemoteOtelJournalReplay"
import { RemoteOtelProviderReconciler } from "@/core/storage/remote-config/RemoteOtelProviderReconciler"
import { createLocalJournalRegistration, LocalJournalProvider } from "@/services/telemetry/journal/LocalJournalProvider"
import { TelemetryService } from "@/services/telemetry/TelemetryService"

export interface OrganizationTransport {
    capture(marker: string, privateMarker?: string): void
    dispose(): Promise<void>
}

/** Runs real reconciler/SDK transport inside the isolated E2E Extension Host. */
export async function createOrganizationTransport(directory: string, endpoint: string): Promise<OrganizationTransport> {
    const local = await LocalJournalProvider.create({ directory: path.join(directory, "live"), sessionId: "e2e-org-live" })
    const telemetry = new TelemetryService([createLocalJournalRegistration(local)], TelemetryService.initialMetadata())
    const replay = new BoundedJournalReplay({
        directory: path.join(directory, "replay"),
        cursorPath: path.join(directory, "cursor.json"),
    })
    const reconciler = new RemoteOtelProviderReconciler(telemetry, undefined, {
        replay: (config, signal) => replay.replay(config, signal),
        healthyProbeIntervalMs: 100,
        replayInitialBackoffMs: 100,
        replayMaxBackoffMs: 100,
        replayTimeoutMs: 2_000,
    })
    // Config discovery is not under test; production validation is left unchanged.
    reconciler.reconcile({
        enabled: true,
        logsExporter: "otlp",
        otlpProtocol: "http/json",
        otlpEndpoint: endpoint,
        logBatchTimeout: 100,
        logBatchSize: 1,
    })
    return {
        capture(marker, privateMarker) {
            // Task IDs are intentionally redacted; correlate via the public provider field.
            telemetry.captureTaskCreated("e2e-org-task", marker)
            if (privateMarker) telemetry.captureRuntimeEvent(privateMarker, { marker: privateMarker }, "info")
        },
        async dispose() {
            reconciler.clear()
            await telemetry.dispose()
        },
    }
}

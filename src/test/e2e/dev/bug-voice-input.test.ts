import { once } from "node:events"
import { copyFile, cp, mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { buffer } from "node:stream/consumers"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { closeElectronHost } from "@e2e/utils/host-lifecycle"
import { expect } from "@playwright/test"
import type { ElectronApplication } from "playwright"

async function isolatedRecorder(root: string) {
    const source = E2ETestHelper.CODEBASE_ROOT_DIR
    const extension = path.join(root, "speech-extension")
    const recorder = path.join(extension, "dist", "node_modules", "@picovoice", "pvrecorder-node")
    await mkdir(recorder, { recursive: true })
    for (const item of ["package.json", "webview-ui/build", "assets", "dist/extension.js", "dist/metrics-worker.js"]) {
        await cp(path.join(source, item), path.join(extension, item), { recursive: true })
    }
    await copyFile(path.join(E2ETestHelper.E2E_TESTS_DIR, "fixtures", "speech-input.cjs"), path.join(recorder, "index.js"))
    return { extension, recorder }
}

async function configureSpeech(root: string, baseUrl: string) {
    const settings = path.join(root, "data", "settings", "settings.json")
    const profiles = path.join(root, "data", "settings", "api_profiles.json")
    const catalog = JSON.parse(await readFile(profiles, "utf8")) as Array<{ id: string; usedFor: string[]; baseUrl: string }>
    const speech = catalog.find((profile) => profile.id === "dline-e2e-mock-deepseek")
    if (!speech) throw new Error("Missing test speech profile")
    speech.usedFor = ["speech"]
    speech.baseUrl = baseUrl
    await writeFile(profiles, JSON.stringify(catalog))
    const state = JSON.parse(await readFile(settings, "utf8"))
    await writeFile(settings, JSON.stringify({ ...state, speechInputEnabled: true, speechProfileId: speech.id }))
}

e2e("voice failures expire before a low-gain retry", async ({ dlineDir, helper, openVSCode, server, workspaceDir }) => {
    const { extension, recorder } = await isolatedRecorder(dlineDir)
    const uploads: Buffer[] = []
    const asr = createServer(async (request, response) => {
        if (request.method !== "POST" || request.url !== "/v1/tools/asr") {
            response.writeHead(404).end()
            return
        }
        uploads.push(await buffer(request))
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ text: "quiet transcript" }))
    })
    let app: ElectronApplication | undefined
    asr.listen(0, "127.0.0.1")
    try {
        await once(asr, "listening")
        const address = asr.address()
        if (!address || typeof address === "string") throw new Error("Missing local ASR port")
        await configureSpeech(dlineDir, `http://127.0.0.1:${address.port}`)
        app = await openVSCode(workspaceDir, {}, { sourceExtensionPath: extension })
        const page = await app.firstWindow()
        await E2ETestHelper.openClineSidebar(page)
        const sidebar = await helper.getSidebar(page)
        await E2ETestHelper.dismissWhatsNewModal(sidebar)
        await helper.signin(sidebar)
        const input = sidebar.getByTestId("chat-input")
        await input.fill("draft")
        const mic = sidebar.getByTestId("speech-input-button")
        const notice = sidebar.getByTestId("speech-input-notice")
        await mic.click()
        await expect(notice).toContainText("No audio input device")
        const shownAt = Date.now()
        await expect(notice).toHaveCount(0, { timeout: 13_000 })
        expect(Date.now() - shownAt).toBeGreaterThanOrEqual(9_000)
        expect(uploads).toHaveLength(0)
        await writeFile(path.join(recorder, "attached"), "")
        await mic.click()
        await expect(sidebar.getByTestId("speech-waveform")).toHaveAttribute("data-bars", /^[1-9]\d*$/)
        await mic.click()
        await expect
            .poll(() => input.evaluate((el) => (el instanceof HTMLTextAreaElement ? el.value : el.textContent)))
            .toBe("draft quiet transcript")
        expect(uploads).toHaveLength(1)
        const wav = uploads[0].indexOf("RIFF")
        expect(wav).toBeGreaterThan(0)
        expect(uploads[0].readUInt32LE(wav + 24)).toBe(16000)
        expect(uploads[0].readUInt32LE(wav + 40)).toBeGreaterThanOrEqual(2 * 1600 * 2)
        expect(server.openAiRequestCount).toBe(0)
    } finally {
        asr.close()
        await closeElectronHost(app)
    }
})

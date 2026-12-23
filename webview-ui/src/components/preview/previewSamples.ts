import type { MediaFormat } from "@shared/preview"

export interface PreviewSample {
    path: string
    content: string
    format?: MediaFormat
    assets?: [string, string][]
}

/** Local use references and a non-widescreen viewBox exercise the animation player. */
export const cycle: PreviewSample = {
    format: "svg",
    path: "coast.svg",
    content: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1080 760">
    <defs>
        <linearGradient id="sky" x2="0" y2="1"><stop stop-color="#9adada"/><stop offset="1" stop-color="#fff1c8"/></linearGradient>
        <g id="wheel" stroke="#1e3950" fill="none">
            <circle r="123" stroke-width="17"/><circle r="110" stroke="#fff7dc" stroke-width="5"/>
            <path d="M-110 0H110M0-110V110M-78-78L78 78M-78 78L78-78" stroke-width="4"/>
            <circle r="11" fill="#ea6942"/><animateTransform attributeName="transform" type="rotate" from="0" to="360" dur="1.4s" repeatCount="indefinite"/>
        </g>
    </defs>
    <rect width="1080" height="760" fill="url(#sky)"/><circle cx="820" cy="164" r="100" fill="#ffdd83"/>
    <path d="M0 370Q120 250 260 322T540 321T900 310L1080 266V610H0Z" fill="#67b8b8"/>
    <path d="M0 432Q220 365 540 443T1080 410V620H0Z" fill="#2d838d"/>
    <rect y="589" width="1080" height="171" fill="#ffcf91"/>
    <path d="M0 695H1500" stroke="#fff4cd" stroke-width="11" stroke-dasharray="114 86"><animate attributeName="stroke-dashoffset" from="0" to="200" dur="0.6s" repeatCount="indefinite"/></path>
    <ellipse cx="540" cy="641" rx="381" ry="13" fill="#cb855b" opacity=".52"/>
    <use href="#wheel" x="295" y="508"/><use href="#wheel" x="779" y="508"/>
    <g stroke="#e75937" stroke-width="22" fill="none" stroke-linecap="round" stroke-linejoin="round">
        <path d="M295 508L445 316L525 508H295M445 316H696L525 508M779 508L668 241H738"/>
        <path d="M444 316L417 245M351 239H458M733 241H755" stroke="#1e3950"/>
    </g>
    <circle cx="525" cy="508" r="44" fill="#ffde86" stroke="#1e3950" stroke-width="12"/>
    <g transform="translate(525 508)"><g stroke="#1e3950" stroke-width="15" stroke-linecap="round"><path d="M0-63V63M-16-63H16M-16 63H16"/>
    <animateTransform attributeName="transform" type="rotate" from="0" to="360" dur="2.8s" repeatCount="indefinite"/></g></g>
    </svg>`,
}

function panorama() {
    const canvas = document.createElement("canvas")
    canvas.width = 640
    canvas.height = 360
    return canvas
}

function draw(canvas: HTMLCanvasElement, progress: number) {
    const context = canvas.getContext("2d")!
    const sky = context.createLinearGradient(0, 0, 0, 260)
    sky.addColorStop(0, "#493b72")
    sky.addColorStop(1, "#ff916b")
    context.fillStyle = sky
    context.fillRect(0, 0, 640, 360)
    context.fillStyle = "#ffe29a"
    context.beginPath()
    context.arc(430, 140 + progress * 60, 70, 0, 2 * Math.PI)
    context.fill()
    context.fillStyle = "#77456c"
    context.fill(new Path2D("M0 162L120 95L328 222L550 142L640 189V360H0Z"))
    context.fillStyle = "#392e57"
    context.fill(new Path2D("M0 182L220 258L388 216L490 245L640 177V360H0Z"))
    context.fillStyle = "#1c233e"
    context.fill(new Path2D("M0 246Q280 380 640 237V360H0Z"))
    context.strokeStyle = "#fff8cf"
    context.lineWidth = 3
    context.save()
    context.translate(80 + progress * 420, 90 + 10 * Math.sin(progress * 14))
    context.stroke(new Path2D("M-32 0Q-22-3-17 7Q-13-3-2-3M10-18Q18-21 23-13Q28-23 37-22"))
    context.restore()
}

const still = panorama()
draw(still, 0.36)
export const sunset: PreviewSample = { path: "sunset.png", format: "png", content: still.toDataURL() }

/** Record only the generated canvas. No microphone, camera or external media. */
async function recordClip(mimeType: string): Promise<Blob> {
    const canvas = panorama()
    const stream = canvas.captureStream(15)
    try {
        const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 250_000 })
        const chunks: Blob[] = []
        const recording = new Promise<Blob>((resolve) => {
            recorder.ondataavailable = (event) => chunks.push(event.data)
            recorder.onstop = () => resolve(new Blob(chunks, { type: "video/mp4" }))
        })
        recorder.start()
        for (let i = 0; i <= 36; i++) {
            draw(canvas, i / 36)
            await new Promise((resolve) => setTimeout(resolve, 67))
        }
        if (recorder.state !== "inactive") recorder.stop()
        return await recording
    } finally {
        for (const track of stream.getTracks()) track.stop()
    }
}

/** A working encoder does not guarantee that this browser can decode the result. */
async function decodable(clip: Blob) {
    const video = document.createElement("video")
    const url = URL.createObjectURL(clip)
    try {
        return await new Promise<boolean>((resolve) => {
            const timeout = setTimeout(() => resolve(false), 4000)
            const finish = (ok: boolean) => {
                clearTimeout(timeout)
                resolve(ok)
            }
            video.onloadeddata = () => finish(video.videoWidth > 0 && video.duration > 0)
            video.onerror = () => finish(false)
            video.preload = "auto"
            video.src = url
        })
    } finally {
        video.removeAttribute("src")
        video.load()
        URL.revokeObjectURL(url)
    }
}

export async function recordSunset(): Promise<PreviewSample> {
    const codecs = ["video/mp4;codecs=avc1.42E01E", "video/mp4;codecs=vp9", "video/mp4"]
    for (const type of codecs) {
        if (!MediaRecorder.isTypeSupported(type)) continue
        const clip = await recordClip(type).catch(() => undefined)
        if (!clip || !(await decodable(clip))) continue
        const bytes = new Uint8Array(await clip.arrayBuffer())
        if (String.fromCharCode(...bytes.slice(4, 8)) !== "ftyp") continue
        const data = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
        return { path: "flight.mp4", format: "mp4", content: `data:video/mp4;base64,${data}` }
    }
    throw new Error("No supported MP4 encoder and decoder pair. Open this story in a Chromium browser with MP4 support.")
}

export const counter: PreviewSample = {
    path: "index.html",
    content: `<!doctype html><html lang="zh-CN"><head><link rel="stylesheet" href="counter.css"></head>
    <body><main><h1>手冲咖啡</h1><p>每杯用 15 g 咖啡豆，按 1 : 16 加水。</p>
    <div><button aria-label="减少一杯">−</button><strong>1 杯</strong><button aria-label="增加一杯">+</button></div>
    <output>15 g 豆 · 240 ml 水</output></main><script src="counter.js"></script></body></html>`,
    assets: [
        [
            "counter.css",
            `body{display:grid;place-items:center;min-height:100vh;margin:0;color:#3a261e;background:#fff4df;font:15px system-ui;text-align:center}
        main{padding:16px}h1{letter-spacing:.1em;margin:0}p{color:#85634f}div{display:flex;align-items:center;justify-content:center;gap:28px;margin:28px 0}
        button{cursor:pointer;border:0;border-radius:50%;background:#236353;color:white;width:40px;height:40px;font-size:24px}button:disabled{opacity:.4}strong{font-size:22px}output{font-weight:bold}`,
        ],
        [
            "counter.js",
            `let cups=1;const [less,more]=document.querySelectorAll('button');
        function update(delta){cups+=delta;less.disabled=cups<=1;more.disabled=cups>=12;document.querySelector('strong').textContent=cups+' 杯';
        document.querySelector('output').textContent=(cups*15)+' g 豆 · '+(cups*240)+' ml 水'}
        less.onclick=()=>update(-1);more.onclick=()=>update(1);update(0);`,
        ],
    ],
}

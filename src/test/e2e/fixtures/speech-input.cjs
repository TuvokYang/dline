const { existsSync } = require("node:fs")
const { join } = require("node:path")
const { setTimeout: wait } = require("node:timers/promises")

// Loaded by the real recording worker in the isolated test extension only.
exports.PvRecorder = class {
    static getAvailableDevices() {
        return existsSync(join(__dirname, "attached")) ? ["Synthetic input"] : []
    }

    constructor(length) {
        this.length = length
        this.frame = 0
    }

    start() {}
    stop() {}
    release() {}

    async read() {
        await wait(100)
        const peak = [8, 8, 160, 110, 200, 8, 8][this.frame++ % 7]
        return Int16Array.from({ length: this.length }, (_, i) => Math.round(peak * Math.sin((Math.PI * i) / 32)))
    }
}

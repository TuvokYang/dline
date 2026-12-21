import { execFileSync } from "node:child_process"
import { targets, verifyAll } from "./artifacts.mjs"

// Packaging jobs consume the artifacts from this workflow run. Never replace
// the Linux artifact by compiling again on the packaging runner.
if (process.env.DLINE_NOTIFIER_PREBUILT === "1") {
    verifyAll()
} else if (targets.includes(`${process.platform}-${process.arch}`)) {
    const npm = process.env.npm_execpath
    if (!npm) throw new Error("Use npm run build:notifier")
    const options = { cwd: import.meta.dirname, stdio: "inherit" }
    execFileSync(process.execPath, [npm, "ci", "--ignore-scripts", "--no-audit", "--no-fund"], options)
    execFileSync(process.execPath, ["build.mjs"], options)
}

async function main(): Promise<void> {
    const { runCli } = await import("../../../../src/packages/architecture-verifier/dist/index.js")
    process.exitCode = await runCli(process.argv.slice(2))
}

main().catch((error: unknown) => {
    console.error("Cannot load Dline architecture verifier:", error)
    process.exitCode = 2
})

import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { expect } from "@playwright/test"

e2e.use({ mockConda: true })

e2e(
    "Python Env Manager - persists and reloads Conda, switches to venv, then clears the pre-command",
    async ({ helper, sidebar, userDataDir, workspaceDir }) => {
        e2e.setTimeout(120_000)
        await helper.signin(sidebar)

        await sidebar.getByRole("button", { name: "Show Dline Rules & Workflows", exact: true }).first().click()
        await sidebar.getByRole("button", { name: "Environments", exact: true }).click()
        const terminalProfile = sidebar.getByLabel("Terminal Profile")
        await expect(terminalProfile).toHaveValue("default")
        await expect(terminalProfile.locator('option[value="default"]')).toHaveText("Default")
        await sidebar.getByRole("tab", { name: "Commands" }).click()
        const manager = sidebar.getByLabel("Python Env Manager")
        const condaEnvironment = sidebar.getByLabel("Conda environment", { exact: true })
        const preCommand = sidebar.getByRole("textbox", { name: "Pre command 1" })
        const configPath = path.join(workspaceDir, ".agents", "bashrc.yml")

        await e2e.step("Select and persist a Conda environment", async () => {
            await manager.selectOption("conda")
            await expect(sidebar.getByRole("button", { name: "Refresh Conda environments" })).toHaveCount(0)
            await expect(sidebar.getByRole("button", { name: "Review changes" })).toHaveCount(0)
            await expect(sidebar.getByRole("button", { name: "Confirm Save" })).toHaveCount(0)
            await expect(sidebar.getByRole("button", { name: "Open config" })).toHaveCount(0)
            await expect(sidebar.getByRole("button", { name: "Reinitialize" })).toHaveCount(0)

            await expect(condaEnvironment).toBeEnabled()
            await expect(condaEnvironment.locator("option")).toHaveText(["Select environment", "base", "dline"])
            await expect(preCommand).toHaveValue("conda activate base")
            await condaEnvironment.selectOption("dline")
            await expect(preCommand).toHaveValue("conda activate dline")

            const concreteDefaultProfile =
                process.platform === "win32" ? "powershell" : process.platform === "darwin" ? "zsh" : "bash"
            await expect
                .poll(async () => await readFile(configPath, "utf8").catch(() => ""))
                .toContain(`      ${concreteDefaultProfile}:`)
            await expect.poll(async () => await readFile(configPath, "utf8").catch(() => "")).toContain("conda activate dline")
        })

        await e2e.step("Reload an external change to the saved Conda environment", async () => {
            const config = await readFile(configPath, "utf8")
            await writeFile(configPath, config.replace("conda activate dline", "conda activate base"), "utf8")
            await expect(condaEnvironment).toHaveValue("base", { timeout: 5000 })
            await expect(preCommand).toHaveValue("conda activate base")
        })

        await e2e.step("Replace the Conda command with venv and then disable activation", async () => {
            await manager.selectOption("venv")
            const venvPath = sidebar.getByLabel("venv path")
            const configuredVenvPath = process.platform === "win32" ? "${workspaceFolder}\\.venv" : "${workspaceFolder}/.venv"
            const activationCommand =
                process.platform === "win32"
                    ? '& "${workspaceFolder}\\.venv\\Scripts\\Activate.ps1"'
                    : ". '${workspaceFolder}/.venv/bin/activate'"
            await venvPath.fill(configuredVenvPath)
            await expect(preCommand).toHaveValue(activationCommand)
            await expect.poll(() => readFile(configPath, "utf8")).toContain(activationCommand)

            await manager.selectOption("none")
            await expect(preCommand).toHaveCount(0)
            await expect.poll(() => readFile(configPath, "utf8").catch(() => "")).not.toContain("activate")
        })

        await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
    },
)

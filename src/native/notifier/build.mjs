import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync } from "node:fs"
import { join, parse, resolve } from "node:path"
import headers from "node-api-headers"

const { platform, arch } = process
if (!["x64", "arm64"].includes(arch)) throw new Error(`Unsupported host architecture: ${arch}`)
const target = `${platform}-${arch}`
const root = import.meta.dirname
const work = resolve(root, "../../../tmp/notifier", target)
const output = resolve(root, "../../../dist/notifier", target)
const binary = join(output, "notifier.node")
const includes = [headers.include_dir, join(root, "node_modules/node-addon-api")]
const addon = join(root, "addon.cpp")
mkdirSync(work, { recursive: true })
mkdirSync(output, { recursive: true })

function run(command, args, env = process.env) {
    execFileSync(command, args, { cwd: work, env, stdio: "inherit" })
}

function latest(directory, required) {
    const version = readdirSync(directory)
        .filter((name) => /^\d+(\.\d+)+$/.test(name) && existsSync(join(directory, name, required)))
        .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0]
    if (!version) throw new Error(`No compatible toolset in ${directory}`)
    return version
}

function windows() {
    const programs = process.env["ProgramFiles(x86)"]
    const vswhere = join(programs, "Microsoft Visual Studio/Installer/vswhere.exe")
    const host = arch === "arm64" ? "Hostarm64" : "Hostx64"
    const bin = join("bin", host, arch)
    const vs = execFileSync(vswhere, ["-latest", "-products", "*", "-property", "installationPath", "-utf8"], {
        encoding: "utf8",
    }).trim()
    if (!vs) throw new Error("Visual Studio C++ tools are required")
    const tools = join(vs, "VC/Tools/MSVC")
    const vc = join(tools, latest(tools, join(bin, "cl.exe")))
    const sdk = [process.env.WindowsSdkDir, join(programs, "Windows Kits/10"), join(parse(vs).root, "Windows Kits/10")].find(
        (dir) => dir && existsSync(join(dir, "Include")),
    )
    if (!sdk) throw new Error("Set WindowsSdkDir to the Windows SDK installation directory")
    const version = latest(join(sdk, "Include"), "cppwinrt/winrt/Windows.UI.Notifications.h")
    const env = {
        ...process.env,
        INCLUDE: [
            join(vc, "include"),
            ...["shared", "um", "ucrt", "winrt", "cppwinrt"].map((p) => join(sdk, "Include", version, p)),
        ].join(";"),
        LIB: [join(vc, "lib", arch), ...["um", "ucrt"].map((p) => join(sdk, "Lib", version, p, arch))].join(";"),
        TMP: work,
        TEMP: work,
    }
    run(join(vc, bin, "lib.exe"), ["/nologo", `/machine:${arch}`, `/def:${headers.def_paths.node_api_def}`, "/out:node.lib"], env)
    const flags = ["/nologo", "/std:c++20", "/O2", "/EHsc", "/MT", "/utf-8", "/LD", "/DNOMINMAX", "/DNAPI_VERSION=8"]
    // Compile-time ownership checks contain no entry point or runtime code.
    const sources = [
        addon,
        join(root, "windows/toast.cpp"),
        join(root, "windows/delay.cpp"),
        join(root, "windows/registration.test.cpp"),
    ]
    const libs = ["node.lib", "windowsapp.lib", "advapi32.lib", "delayimp.lib", "/DELAYLOAD:node.exe"]
    const link = ["/link", `/OUT:${binary}`, "/IMPLIB:notifier.lib", ...libs]
    run(join(vc, bin, "cl.exe"), [...flags, ...includes.map((p) => `/I${p}`), ...sources, ...link], env)
}

if (platform === "win32") windows()
else {
    const args = ["-std=c++20", "-fPIC", "-O2", "-DNAPI_VERSION=8", ...includes.map((p) => `-I${p}`), addon, "-o", binary]
    if (platform === "darwin") {
        const frameworks = ["-framework", "Foundation", "-framework", "UserNotifications"]
        const options = ["-bundle", "-undefined", "dynamic_lookup", "-fobjc-arc"]
        run("clang++", [...args, join(root, "macos.mm"), ...options, ...frameworks])
    } else if (platform === "linux") {
        const flags = execFileSync("pkg-config", ["--cflags", "--libs", "gio-2.0"], { encoding: "utf8" }).trim().split(/\s+/)
        run("g++", [...args, join(root, "linux.cpp"), "-shared", "-pthread", ...flags])
    } else throw new Error(`Unsupported host: ${platform}`)
}
console.log(`Built ${binary}`)

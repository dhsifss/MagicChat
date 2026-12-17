import { mkdtemp, rm, writeFile, copyFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { build } from "vite"
import electron from "electron"
const root = path.resolve(import.meta.dirname, "../..")
const temporary = await mkdtemp(path.join(os.tmpdir(), "document-windows-"))
try {
  await build({
    configFile: false,
    root,
    logLevel: "error",
    build: {
      ssr: "src/main/document-workspace.ts",
      outDir: temporary,
      emptyOutDir: true,
      rollupOptions: {
        external: ["electron"],
        output: { format: "esm", entryFileNames: "workspace.mjs" },
      },
    },
  })
  await writeFile(
    path.join(temporary, "package.json"),
    JSON.stringify({ type: "module", main: "runtime.mjs" }),
  )
  await writeFile(path.join(temporary, "preload.cjs"), "")
  await copyFile(
    new URL("./document-windows-runtime.mjs", import.meta.url),
    path.join(temporary, "runtime.mjs"),
  )
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(electron, [temporary], { stdio: "inherit", cwd: root, env })
  const timer = setTimeout(() => child.kill("SIGTERM"), 45000)
  const result = await new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("exit", resolve)
  })
  clearTimeout(timer)
  if (result !== 0) process.exitCode = 1
} finally {
  await rm(temporary, { recursive: true, force: true })
}

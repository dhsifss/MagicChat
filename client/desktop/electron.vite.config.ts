import { cpSync } from "node:fs"
import { execFileSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { defineConfig } from "electron-vite"
import renderer from "./vite.renderer.config"

const directory = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  main: {
    plugins: [
      {
        name: "meeting-screen-picker",
        buildStart() {
          if (process.platform === "darwin")
            execFileSync(
              process.execPath,
              [path.join(directory, "scripts/build-screen-picker.mjs")],
              { stdio: "inherit" },
            )
        },
        writeBundle() {
          cpSync(
            path.join(directory, "src/meeting-preview"),
            path.join(directory, "out/meeting-preview"),
            {
              recursive: true,
            },
          )
        },
      },
      {
        name: "client-sdk-assets",
        writeBundle() {
          cpSync(path.join(directory, "../sdk/dist"), path.join(directory, "out/sdk"), {
            recursive: true,
          })
        },
      },
    ],
  },
  preload: {
    build: {
      rollupOptions: {
        input: {
          index: path.join(directory, "src/preload/index.ts"),
          documentWorkspace: path.join(directory, "src/preload/document-workspace.ts"),
          rtcIncoming: path.join(directory, "src/preload/rtc-incoming.ts"),
          meetingCapture: path.join(directory, "src/preload/meeting-capture.ts"),
          meetingPreview: path.join(directory, "src/preload/meeting-preview.ts"),
          mediaPreview: path.join(directory, "src/preload/media-preview.ts"),
          screenshot: path.join(directory, "src/preload/screenshot.ts"),
        },
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer,
})

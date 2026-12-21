import { contextBridge, ipcRenderer } from "electron"

// Dedicated bridge for the remote meeting page. Never expose general desktop IPC.
const channel = process.argv
  .find((argument) => argument.startsWith("--magicmeet-capture-channel="))
  ?.slice("--magicmeet-capture-channel=".length)
if (channel) {
  contextBridge.exposeInMainWorld("magicMeetScreenCapture", {
    native: process.argv.includes("--magicmeet-native-picker=true"),
    setMode: (mode: "native" | "preview") => ipcRenderer.invoke(channel, mode),
    cancel: () => ipcRenderer.invoke(channel, "cancel"),
  })
}

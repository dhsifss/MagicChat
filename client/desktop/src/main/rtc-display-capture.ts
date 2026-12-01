import type { DesktopCapturerSource, Session } from "electron"

type DisplayMediaHandler = NonNullable<Parameters<Session["setDisplayMediaRequestHandler"]>[0]>

/** Complete custom capture requests with the media the renderer requested. */
export function createRTCDisplayMediaHandler(options: {
  platform: string
  isMainFrame: (frame: Parameters<DisplayMediaHandler>[0]["frame"]) => boolean
  selectSource: () => Promise<DesktopCapturerSource | undefined>
}): DisplayMediaHandler {
  return async (request, callback) => {
    if (!options.isMainFrame(request.frame)) {
      callback({})
      return
    }
    try {
      const source = await options.selectSource()
      if (!source || !options.isMainFrame(request.frame)) {
        callback({})
        return
      }
      callback({
        video: source,
        ...(request.audioRequested && options.platform === "win32"
          ? { audio: "loopback" as const }
          : {}),
      })
    } catch {
      callback({})
    }
  }
}

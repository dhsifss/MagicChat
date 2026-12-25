import assert from "node:assert/strict"
import test from "node:test"
import { LocalVideoTrack } from "livekit-client"

test("camera restart keeps exactly one ended listener and releases old captures", async (t) => {
  const tracks: CameraTrack[] = []
  class CameraTrack extends EventTarget {
    id = `camera-${tracks.length}`
    kind = "video"
    enabled = true
    muted = false
    readyState = "live"
    listeners = new Map<string, Set<EventListenerOrEventListenerObject>>()
    constructor() { super(); tracks.push(this) }
    getSettings() { return { width: 640, height: 360, deviceId: "camera" } }
    getConstraints() { return {} }
    async applyConstraints() {}
    stop() { this.readyState = "ended" }
    addEventListener(type: string, callback: EventListenerOrEventListenerObject) {
      const listeners = this.listeners.get(type) ?? new Set()
      assert.equal(listeners.has(callback), false, `duplicate ${type} listener`)
      listeners.add(callback)
      this.listeners.set(type, listeners)
      super.addEventListener(type, callback)
    }
    removeEventListener(type: string, callback: EventListenerOrEventListenerObject) {
      this.listeners.get(type)?.delete(callback)
      super.removeEventListener(type, callback)
    }
  }
  class CaptureStream {
    tracks: CameraTrack[]
    constructor(tracks: CameraTrack[]) { this.tracks = tracks }
    getTracks() { return this.tracks }
    getVideoTracks() { return this.tracks }
    getAudioTracks() { return [] }
  }
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator")
  const streamDescriptor = Object.getOwnPropertyDescriptor(globalThis, "MediaStream")
  Object.defineProperty(globalThis, "MediaStream", { configurable: true, value: CaptureStream })
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    mediaDevices: { getUserMedia: async () => new CaptureStream([new CameraTrack()]) },
  } })
  t.after(() => {
    if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor)
    else Reflect.deleteProperty(globalThis, "navigator")
    if (streamDescriptor) Object.defineProperty(globalThis, "MediaStream", streamDescriptor)
    else Reflect.deleteProperty(globalThis, "MediaStream")
  })
  const video = new LocalVideoTrack(new CameraTrack() as unknown as MediaStreamTrack, {}, false)
  t.after(() => video.stop())
  for (let count = 0; count < 5; count++) {
    await video.restartTrack()
    await video.mute()
    await video.unmute()
  }
  assert.ok(tracks.length >= 6)
  for (const old of tracks.slice(0, -1)) {
    assert.equal(old.readyState, "ended")
    assert.equal(old.listeners.get("ended")?.size, 0)
  }
  assert.equal(tracks.at(-1)?.listeners.get("ended")?.size, 1)
  let ended = 0
  video.on("ended", () => { ended++ })
  tracks.at(-1)!.dispatchEvent(new Event("ended"))
  assert.equal(ended, 1)
})

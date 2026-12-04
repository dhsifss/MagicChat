import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { runInNewContext } from "node:vm"
import { createRequire } from "node:module"
const ts: typeof import("typescript") = createRequire(import.meta.url)(
  "typescript"
)
import { afterEach, expect, it, vi } from "vitest"
import type { RoomConnectOptions, RoomOptions } from "livekit-client"
import {
  RTCController,
  type RTCSession,
  type RTCTransport,
  type RTCJoinResult,
} from "../../../../shared/rtc"

type MockRoom = InstanceType<ReturnType<typeof mockLiveKit>["Room"]>
const sdk = vi.hoisted(() => ({
  rooms: [] as MockRoom[],
  plans: [] as (() => Promise<void>)[],
}))
function mockLiveKit() {
  return {
    Track: {
      Kind: { Audio: "audio" },
      Source: { Camera: "camera", ScreenShare: "screen" },
    },
    RoomEvent: {
      TrackPublished: "published",
      TrackSubscribed: "subscribed",
      TrackUnsubscribed: "unsubscribed",
      Disconnected: "disconnected",
      Reconnecting: "reconnecting",
      SignalReconnecting: "signal",
      Reconnected: "reconnected",
      LocalTrackPublished: "local-published",
      LocalTrackUnpublished: "local-unpublished",
      TrackMuted: "muted",
      TrackUnmuted: "unmuted",
    },
    Room: class {
      remoteParticipants = new Map()
      localParticipant = {
        isScreenShareEnabled: false,
        getTrackPublication: () => undefined,
        setCameraEnabled: vi.fn(async (enabled: boolean, options: unknown) => {
          void enabled
          void options
        }),
        setScreenShareEnabled: vi.fn(async (enabled: boolean) => {
          this.localParticipant.isScreenShareEnabled = enabled
          this.emit(enabled ? "local-published" : "local-unpublished")
        }),
      }
      callbacks = new Map<string, (() => void)[]>()
      options: RoomOptions
      connect = vi.fn(async (...args: [string, string, RoomConnectOptions]) => {
        // Retain the SDK call signature so tests can inspect connect options.
        void args
        await sdk.plans.shift()?.()
      })
      disconnect = vi.fn(async () => {})
      constructor(options: RoomOptions) {
        this.options = options
        sdk.rooms.push(this)
      }
      on(event: string, handler: () => void) {
        this.callbacks.set(event, [
          ...(this.callbacks.get(event) ?? []),
          handler,
        ])
      }
      removeAllListeners() {
        this.callbacks.clear()
      }
      emit(event: string) {
        for (const fn of this.callbacks.get(event) ?? []) fn()
      }
    },
  }
}
vi.mock("livekit-client", () => mockLiveKit())
import { BrowserRTCMedia } from "./browser-media"
// Exercise the desktop adapter with the same controlled SDK boundary, without
// requiring a second application's node_modules in the web test job.
const desktopExports: { BrowserRTCMedia?: typeof BrowserRTCMedia } = {}
runInNewContext(
  ts.transpileModule(
    readFileSync(
      resolve(
        process.cwd(),
        "../desktop/src/renderer/features/rtc/browser-media.ts"
      ),
      "utf8"
    ),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }
  ).outputText,
  {
    exports: desktopExports,
    document,
    navigator,
    require(name: string) {
      if (name.endsWith("rtc-browser-media")) return { BrowserRTCMedia }
      throw new Error(name)
    },
  }
)
const DesktopRTCMedia = desktopExports.BrowserRTCMedia!
const result = () =>
  ({
    livekit_url: "wss://rtc.test",
    token: "token",
    connection_id: "c",
    expires_at: new Date(Date.now() + 20000).toISOString(),
    snapshot: { server_time: new Date().toISOString() },
  }) as RTCJoinResult
afterEach(() => {
  sdk.rooms = []
  sdk.plans = []
  document.body.innerHTML = ""
})

it.each([
  ["web", BrowserRTCMedia],
  ["desktop", DesktopRTCMedia],
] as const)(
  "%s keeps a visible popup video active when its opener is hidden",
  async (_platform, Adapter) => {
    const actual =
      await vi.importActual<typeof import("livekit-client")>("livekit-client")
    class PopupVideoTrack extends actual.RemoteVideoTrack {
      listenToOpener() {
        this.addAppVisibilityListener()
      }
      stopListeningToOpener() {
        this.removeAppVisibilityListener()
      }
    }
    const media = new Adapter()
    await media.connect(result(), vi.fn())
    const option = sdk.rooms[0].options.adaptiveStream
    const settings = option === true ? {} : option || undefined
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible")
    vi.useFakeTimers()
    const track = new PopupVideoTrack(
      { id: "popup-camera", enabled: true } as MediaStreamTrack,
      "TR_popup",
      {} as RTCRtpReceiver,
      settings
    )
    const popup = document.implementation.createHTMLDocument("meeting")
    const elementInfo = {
      element: popup.createElement("video"),
      width: () => 640,
      height: () => 360,
      visible: true,
      pictureInPicture: false,
      visibilityChangedAt: 0,
      observe: vi.fn(),
      stopObserving: vi.fn(),
      handleVisibilityChanged: undefined as (() => void) | undefined,
    }
    const changed = vi.fn()
    track.on(actual.TrackEvent.VisibilityChanged, changed)
    try {
      expect(track.isAdaptiveStream).toBe(true)
      track.listenToOpener()
      track.observeElementInfo(elementInfo)
      expect(changed).toHaveBeenLastCalledWith(true, track)
      changed.mockClear()
      visibility.mockReturnValue("hidden")
      document.dispatchEvent(new Event("visibilitychange"))
      await vi.advanceTimersByTimeAsync(10000)
      expect(changed).not.toHaveBeenCalledWith(false, track)
      // Per-element visibility still pauses a hidden popup tile.
      elementInfo.visible = false
      elementInfo.handleVisibilityChanged?.()
      expect(changed).toHaveBeenLastCalledWith(false, track)
      elementInfo.visible = true
      elementInfo.handleVisibilityChanged?.()
      expect(changed).toHaveBeenLastCalledWith(true, track)
    } finally {
      track.stopObservingElementInfo(elementInfo)
      track.stopListeningToOpener()
      track.removeAllListeners()
      vi.clearAllTimers()
      vi.useRealTimers()
      visibility.mockRestore()
      await media.disconnect()
    }
  }
)

it("maps initial 503 to a retry and cleans the failed Room without a final-disconnect callback", async () => {
  const media = new BrowserRTCMedia()
  const disconnected = vi.fn()
  sdk.plans.push(async () => {
    sdk.rooms[0].emit("disconnected")
    throw {
      reasonName: "InternalError",
      context: { status: 503 },
      message: "opaque-url",
    }
  })
  await expect(media.connect(result(), disconnected)).rejects.toMatchObject({
    code: "media_retry",
  })
  expect(disconnected).not.toHaveBeenCalled()
  expect(sdk.rooms[0].options.publishDefaults).toEqual({
    videoCodec: "h264",
    backupCodec: false,
  })
  expect(sdk.rooms[0].disconnect).toHaveBeenCalledTimes(1)
  expect(document.querySelectorAll("[data-rtc-audio]")).toHaveLength(0)
})
it("forwards signal and media recovery events only from the current connected Room", async () => {
  const media = new BrowserRTCMedia()
  const events = vi.fn()
  const disconnected = vi.fn()
  await media.connect(result(), disconnected, events)
  const room = sdk.rooms[0]
  room.emit("signal")
  room.emit("reconnecting")
  room.emit("reconnected")
  expect(events.mock.calls.map((args) => args[0])).toEqual([
    "reconnecting",
    "reconnecting",
    "reconnected",
  ])
  expect(
    room.options.reconnectPolicy!.nextRetryDelayInMs({
      retryCount: 0,
      elapsedMs: 8000,
    })
  ).toBeNull()
  expect(room.connect.mock.calls[0][2].maxRetries).toBe(0)
  await media.disconnect()
  room.emit("disconnected")
  expect(disconnected).not.toHaveBeenCalled()
})
it("a cancelled old connect cannot remove the replacement Room or its audio element", async () => {
  const media = new BrowserRTCMedia()
  let finish!: () => void
  let started!: () => void
  const entering = new Promise<void>((resolve) => {
    started = resolve
  })
  sdk.plans.push(
    () =>
      new Promise((resolve) => {
        finish = resolve
        started()
      })
  )
  const old = media.connect(result(), vi.fn()).catch((error) => error)
  await entering
  await media.disconnect()
  await media.connect(result(), vi.fn())
  const replacement = sdk.rooms[1]
  finish()
  expect(await old).toMatchObject({ code: "media_cancelled" })
  expect(media.room).toBe(replacement)
  expect(replacement.disconnect).not.toHaveBeenCalled()
  expect(document.querySelectorAll("[data-rtc-audio]")).toHaveLength(1)
  await media.disconnect()
})
it.each([401, 403, 404])(
  "authorization or missing-room %i asks for business resynchronization",
  async (status) => {
    const media = new BrowserRTCMedia()
    sdk.plans.push(async () => {
      throw { reasonName: "NotAllowed", status }
    })
    await expect(media.connect(result(), vi.fn())).rejects.toMatchObject({
      code: "media_resync",
    })
  }
)

it("shutdown during pending initial cleanup prevents even creating a Room", async () => {
  const media = new BrowserRTCMedia()
  const pending = media.connect(result(), vi.fn()).catch((error) => error)
  await media.disconnect()
  expect(await pending).toMatchObject({ code: "media_cancelled" })
  expect(sdk.rooms).toHaveLength(0)
})

for (const [platform, Media] of [
  ["web", BrowserRTCMedia],
  ["desktop", DesktopRTCMedia],
] as const) {
  it(`${platform}: quality choices update live capture, survive reconnect, and do not enable a muted camera`, async () => {
    const media = new Media()
    await media.connect(result(), vi.fn())
    const room = sdk.rooms[0]
    const track = {
      isMuted: false,
      restartTrack: vi.fn(async () => {}),
      stop: vi.fn(),
    }
    vi.spyOn(room.localParticipant, "getTrackPublication").mockReturnValue({
      videoTrack: track,
    } as never)
    await media.setVideoQuality("720p")
    expect(track.restartTrack).toHaveBeenLastCalledWith({
      resolution: { width: 1280, height: 720, frameRate: 30 },
    })
    expect(media.videoQuality).toBe("720p")
    track.isMuted = true
    await media.setVideoQuality("1080p")
    expect(track.restartTrack).toHaveBeenCalledTimes(1)
    expect(room.localParticipant.setCameraEnabled).not.toHaveBeenCalled()
    await media.camera(true)
    expect(track.restartTrack).toHaveBeenLastCalledWith({
      resolution: { width: 1920, height: 1080, frameRate: 30 },
    })
    await media.connect(result(), vi.fn())
    expect(sdk.rooms[1].options.videoCaptureDefaults?.resolution).toEqual({
      width: 1920,
      height: 1080,
      frameRate: 30,
    })
    await media.disconnect()
  })
  it(`${platform}: quality failure keeps the last choice and cleanup stops a late capture`, async () => {
    const media = new Media()
    await media.connect(result(), vi.fn())
    const room = sdk.rooms[0]
    const track = {
      isMuted: false,
      restartTrack: vi.fn(async () => {}),
      stop: vi.fn(),
    }
    vi.spyOn(room.localParticipant, "getTrackPublication").mockReturnValue({
      videoTrack: track,
    } as never)
    track.restartTrack.mockRejectedValueOnce(new Error("device unavailable"))
    await media.setVideoQuality("1080p")
    expect(media.videoQuality).toBe("360p")
    expect(media.videoQualityError).toContain("无法切换")
    let finish!: () => void
    track.restartTrack.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const pending = media.setVideoQuality("720p")
    expect(media.isChangingVideoQuality()).toBe(true)
    await media.disconnect()
    finish()
    await pending
    expect(track.stop).toHaveBeenCalledOnce()
    expect(media.videoQuality).toBe("360p")
    expect(media.isChangingVideoQuality()).toBe(false)
  })
  it(`${platform}: local screen lifecycle updates the controller and next click opens capture`, async () => {
    const media = new Media()
    const selected = {
      id: "session",
      room_id: "room",
      conversation_id: "conversation",
      kind: "meeting",
      media_mode: "video",
      status: "active",
      version: 3,
      created_by: "me",
      locked: false,
      end_reason: "",
      created_at: new Date().toISOString(),
      started_at: new Date().toISOString(),
      ended_at: null,
      deadline: null,
      server_time: new Date().toISOString(),
      members: [],
      participants: [],
      connections: [],
      invitations: [],
      allowed_actions: ["join", "leave"],
      lease: null,
      connection: {
        id: "c",
        user_id: "me",
        identity: "me",
        generation: 1,
        status: "connected",
        connection_phase: "connected",
        phase_deadline: null,
        recovery_deadline: null,
      },
    } as RTCSession
    const join = {
      ...result(),
      snapshot: selected,
      credential_status: "issued",
    }
    const request: RTCTransport = async <T>(path: string) => {
      if (path === "/rtc/capabilities") return { enabled: true } as T
      if (path === "/rtc/preferences") return {} as T
      if (path.startsWith("/rtc/sessions/active"))
        return { sessions: [selected], next_offset: 0 } as T
      if (path.endsWith("/join")) return join as T
      return selected as T
    }
    media.requestPermissions = vi.fn(async () => {})
    const controller = new RTCController(request, media, "me")
    try {
      await controller.start()
      await controller.join(selected)
      await controller.toggleScreen()
      expect(controller.getSnapshot().screen).toBe(true)
      const room = sdk.rooms[0]
      room.localParticipant.isScreenShareEnabled = false
      room.emit("local-unpublished")
      expect(controller.getSnapshot().screen).toBe(false)
      expect(controller.getSnapshot().recovering).toBe(false)
      await controller.toggleScreen()
      expect(
        room.localParticipant.setScreenShareEnabled.mock.calls.map(
          (args: unknown[]) => args[0]
        )
      ).toEqual([true, true])
      expect(controller.getSnapshot().screen).toBe(true)
      room.emit("local-unpublished")
      expect(controller.getSnapshot().screen).toBe(true)
      await controller.toggleScreen()
      expect(controller.getSnapshot().screen).toBe(false)
      // Capture can end while the enable promise is still settling.
      room.localParticipant.setScreenShareEnabled.mockImplementationOnce(
        async () => {
          room.localParticipant.isScreenShareEnabled = true
          room.emit("local-published")
          room.localParticipant.isScreenShareEnabled = false
          room.emit("local-unpublished")
        }
      )
      await controller.toggleScreen()
      expect(controller.getSnapshot().screen).toBe(false)
    } finally {
      controller.stop()
      await media.disconnect()
    }
  })
  it(`${platform}: replaced Room track callbacks cannot change current sharing state`, async () => {
    const media = new Media()
    const first = vi.fn(),
      second = vi.fn()
    await media.connect(result(), vi.fn(), undefined, first)
    const oldRoom = sdk.rooms[0]
    const callbacks = [...oldRoom.callbacks.get("local-unpublished")!]
    await media.connect(result(), vi.fn(), undefined, second)
    const replacement = sdk.rooms[1]
    replacement.localParticipant.isScreenShareEnabled = true
    replacement.emit("local-published")
    expect(second).toHaveBeenLastCalledWith(true)
    const count = second.mock.calls.length
    oldRoom.localParticipant.isScreenShareEnabled = false
    callbacks.forEach((fn) => fn())
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(count)
    await media.disconnect()
  })
}

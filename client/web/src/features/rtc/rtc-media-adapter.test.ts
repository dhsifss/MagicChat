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
    supportsVP9: () => false,
    Track: {
      Kind: { Audio: "audio", Video: "video" },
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
      ActiveSpeakersChanged: "active-speakers",
    },
    Room: class {
      remoteParticipants = new Map()
      localParticipant = {
        isScreenShareEnabled: false,
        setMicrophoneEnabled: vi.fn(
          async (enabled: boolean, capture: unknown, publish: unknown) => {
            void enabled
            void capture
            void publish
          }
        ),
        getTrackPublication: () => undefined,
        unpublishTrack: vi.fn(async () => {}),
        publishTrack: vi.fn(async () => {}),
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
it.each([
  ["web", BrowserRTCMedia],
  ["desktop", DesktopRTCMedia],
] as const)(
  "%s publishes microphones with the speech budget without changing screen-share defaults",
  async (_platform, Adapter) => {
    const media = new Adapter()
    await media.connect(result(), vi.fn())
    await media.microphone(true)
    expect(
      sdk.rooms[0].localParticipant.setMicrophoneEnabled
    ).toHaveBeenCalledWith(true, undefined, {
      audioPreset: { maxBitrate: 24000 },
      dtx: true,
      red: true,
      forceStereo: false,
    })
    expect(sdk.rooms[0].options.publishDefaults?.audioPreset).toBeUndefined()
    await media.disconnect()
  }
)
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
    expect(option).toBe(false)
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
      expect(track.isAdaptiveStream).toBe(false)
      track.listenToOpener()
      visibility.mockReturnValue("hidden")
      document.dispatchEvent(new Event("visibilitychange"))
      await vi.advanceTimersByTimeAsync(10000)
      expect(changed).not.toHaveBeenCalledWith(false, track)
      // The layout controls subscriptions; SDK element observers stay off.
      elementInfo.visible = false
      elementInfo.handleVisibilityChanged?.()
      elementInfo.visible = true
      elementInfo.handleVisibilityChanged?.()
      expect(changed).not.toHaveBeenCalled()
      expect(elementInfo.observe).not.toHaveBeenCalled()
    } finally {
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
  it(`${platform}: speaker changes notify the UI without rescanning every media subscription`, async () => {
    const media = new Media()
    await media.connect(result(), vi.fn())
    const room = sdk.rooms[0]
    const subscriptions = vi.spyOn(room.remoteParticipants, "values")
    const update = vi.fn()
    const unsubscribe = media.subscribe(update)
    const revision = media.getSnapshot()
    Object.assign(room, { activeSpeakers: [{ identity: "speaker" }] })
    room.emit("active-speakers")
    expect(media.getSnapshot()).toBe(revision + 1)
    expect(update).toHaveBeenCalledOnce()
    expect(subscriptions).not.toHaveBeenCalled()
    // Speaker-view layout changes must still apply their actual visible set.
    media.setVisibleVideos(["speaker"])
    expect(subscriptions).toHaveBeenCalledOnce()
    subscriptions.mockClear()
    room.emit("published")
    expect(subscriptions).toHaveBeenCalledOnce()
    unsubscribe()
    await media.disconnect()
  })
  it(`${platform}: a failed unpublish after leaving stops the detached camera`, async () => {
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
    room.localParticipant.unpublishTrack.mockImplementationOnce(async () => {
      await media.disconnect()
      throw new Error("negotiation ended during leave")
    })
    await media.setVideoQuality("720p")
    expect(track.stop).toHaveBeenCalledOnce()
    expect(room.localParticipant.publishTrack).not.toHaveBeenCalled()
    expect(media.videoQuality).toBe("360p")
  })
  it(`${platform}: muting during a quality negotiation runs after the new camera publication`, async () => {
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
    let release!: () => void
    room.localParticipant.unpublishTrack.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    const quality = media.setVideoQuality("720p")
    await vi.waitFor(() => expect(release).toBeTypeOf("function"))
    const mute = media.camera(false)
    await Promise.resolve()
    expect(room.localParticipant.setCameraEnabled).not.toHaveBeenCalled()
    release()
    await Promise.all([quality, mute])
    expect(room.localParticipant.setCameraEnabled).toHaveBeenLastCalledWith(
      false,
      expect.anything(),
      expect.anything()
    )
    expect(
      room.localParticipant.publishTrack.mock.invocationCallOrder[0]
    ).toBeLessThan(
      room.localParticipant.setCameraEnabled.mock.invocationCallOrder[0]
    )
    await media.disconnect()
  })
  it(`${platform}: camera publication follows the selected bitrate and frame budget`, async () => {
    const media = new Media()
    await media.connect(result(), vi.fn())
    const room = sdk.rooms[0]
    await media.setVideoQuality("720p")
    await media.camera(true)
    expect(room.localParticipant.setCameraEnabled).toHaveBeenLastCalledWith(
      true,
      { resolution: { width: 1280, height: 720, frameRate: 15 } },
      expect.objectContaining({
        videoEncoding: { maxFramerate: 15, maxBitrate: 1_200_000 },
      })
    )
    await media.disconnect()
  })
  it(`${platform}: a failed HD publish restores the previous camera without republishing other sources`, async () => {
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
    room.localParticipant.publishTrack.mockRejectedValueOnce(
      new Error("negotiation failed")
    )
    await media.setVideoQuality("720p")
    expect(media.videoQuality).toBe("360p")
    expect(media.videoQualityError).toContain("无法切换")
    expect(room.localParticipant.publishTrack).toHaveBeenLastCalledWith(
      track,
      expect.objectContaining({
        videoEncoding: { maxFramerate: 15, maxBitrate: 550_000 },
      })
    )
    expect(track.restartTrack).toHaveBeenLastCalledWith({
      resolution: { width: 640, height: 360, frameRate: 15 },
    })
    expect(room.localParticipant.setScreenShareEnabled).not.toHaveBeenCalled()
    await media.disconnect()
  })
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
      resolution: { width: 1280, height: 720, frameRate: 15 },
    })
    expect(media.videoQuality).toBe("720p")
    expect(room.localParticipant.unpublishTrack).toHaveBeenCalledWith(
      track,
      false
    )
    expect(room.localParticipant.publishTrack).toHaveBeenLastCalledWith(
      track,
      expect.objectContaining({
        source: "camera",
        videoEncoding: { maxFramerate: 15, maxBitrate: 1_200_000 },
      })
    )
    await media.setVideoQuality("720p")
    expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(1)
    track.isMuted = true
    await media.setVideoQuality("360p")
    expect(track.restartTrack).toHaveBeenCalledTimes(1)
    expect(room.localParticipant.publishTrack).toHaveBeenCalledTimes(1)
    expect(room.localParticipant.setCameraEnabled).not.toHaveBeenCalled()
    await media.camera(true)
    expect(track.restartTrack).toHaveBeenLastCalledWith({
      resolution: { width: 640, height: 360, frameRate: 15 },
    })
    expect(room.localParticipant.publishTrack).toHaveBeenLastCalledWith(
      track,
      expect.objectContaining({
        videoEncoding: { maxFramerate: 15, maxBitrate: 550_000 },
      })
    )
    await media.connect(result(), vi.fn())
    expect(sdk.rooms[1].options.videoCaptureDefaults?.resolution).toEqual({
      width: 640,
      height: 360,
      frameRate: 15,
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
    await media.setVideoQuality("720p")
    expect(media.videoQuality).toBe("360p")
    expect(media.videoQualityError).toContain("无法切换")
    expect(room.localParticipant.publishTrack).toHaveBeenLastCalledWith(
      track,
      expect.objectContaining({
        videoEncoding: { maxFramerate: 15, maxBitrate: 550_000 },
      })
    )
    let finish!: () => void
    track.restartTrack.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const pending = media.setVideoQuality("720p")
    expect(media.isChangingVideoQuality()).toBe(true)
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"))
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

it.each([
  ["web", BrowserRTCMedia],
  ["desktop", DesktopRTCMedia],
] as const)(
  "%s subscribes an off-page new speaker from server metadata",
  async (_platform, Adapter) => {
    const media = new Adapter()
    await media.connect(result(), vi.fn())
    const room = sdk.rooms[0]
    const microphones = Array.from({ length: 99 }, (_, index) => ({
      identity: `peer-${index}`,
      audioTrackPublications: new Map([
        [
          "mic",
          {
            source: "microphone",
            isMuted: false,
            isDesired: false,
            setSubscribed(value: boolean) {
              this.isDesired = value
            },
          },
        ],
      ]),
      videoTrackPublications: new Map(),
    }))
    for (const participant of microphones)
      room.remoteParticipants.set(participant.identity, participant)
    room.emit("published")
    expect(
      microphones.filter(
        (peer) => peer.audioTrackPublications.get("mic")!.isDesired
      )
    ).toHaveLength(16)
    Object.assign(room, { activeSpeakers: [{ identity: "peer-98" }] })
    room.emit("active-speakers")
    expect(microphones[98].audioTrackPublications.get("mic")!.isDesired).toBe(
      true
    )
    expect(
      microphones.filter(
        (peer) => peer.audioTrackPublications.get("mic")!.isDesired
      )
    ).toHaveLength(16)
    await media.disconnect()
  }
)

it.each([
  ["web", BrowserRTCMedia],
  ["desktop", DesktopRTCMedia],
] as const)(
  "%s gives remote video a bounded playout target",
  async (_platform, Adapter) => {
    const media = new Adapter()
    await media.connect(result(), vi.fn())
    const room = sdk.rooms[0]
    const video = { kind: "video", setPlayoutDelay: vi.fn() }
    for (const handler of room.callbacks.get("subscribed") ?? [])
      (handler as unknown as (track: typeof video) => void)(video)
    expect(video.setPlayoutDelay).toHaveBeenCalledWith(0.1)
    await media.disconnect()
  }
)

it.each([
  ["web", BrowserRTCMedia],
  ["desktop", DesktopRTCMedia],
] as const)(
  "%s updates the meeting for speaker changes without repeating level-only notifications",
  async (_platform, Adapter) => {
    const media = new Adapter()
    await media.connect(result(), vi.fn())
    const room = sdk.rooms[0]
    const update = vi.fn()
    const unsubscribe = media.subscribe(update)
    const speakers = (identities: string[]) => {
      Object.assign(room, {
        activeSpeakers: identities.map((identity) => ({ identity })),
      })
      room.emit("active-speakers")
    }
    speakers(["first", "second"])
    const revision = media.getSnapshot()
    speakers(["first", "second"])
    expect(media.getSnapshot()).toBe(revision)
    expect(update).toHaveBeenCalledTimes(1)
    speakers(["second", "first"])
    expect(update).toHaveBeenCalledTimes(2)
    speakers(["second"])
    expect(update).toHaveBeenCalledTimes(3)
    speakers([])
    expect(update).toHaveBeenCalledTimes(4)
    speakers([])
    expect(update).toHaveBeenCalledTimes(4)
    // Publication events still refresh subscriptions even with identical speakers.
    room.emit("published")
    expect(update).toHaveBeenCalledTimes(5)
    unsubscribe()
    await media.disconnect()
  }
)

it.each([
  ["web", BrowserRTCMedia],
  ["desktop", DesktopRTCMedia],
] as const)(
  "%s attaches and removes audio without redrawing video, and reports blocked playback",
  async (_platform, Adapter) => {
    const media = new Adapter()
    await media.connect(result(), vi.fn())
    const room = sdk.rooms[0]
    const update = vi.fn()
    const unsubscribe = media.subscribe(update)
    const subscriptions = vi.spyOn(room.remoteParticipants, "values")
    const element = document.createElement("audio")
    element.play = vi.fn().mockResolvedValue(undefined)
    const audio = {
      kind: "audio",
      attach: () => element,
      detach: () => [element],
    }
    const emit = (event: string, track: unknown) => {
      for (const handler of room.callbacks.get(event) ?? [])
        (handler as unknown as (track: unknown) => void)(track)
    }
    emit("subscribed", audio)
    await Promise.resolve()
    expect(element.isConnected).toBe(true)
    expect(element.autoplay).toBe(true)
    expect(element.play).toHaveBeenCalledOnce()
    emit("unsubscribed", audio)
    expect(element.isConnected).toBe(false)
    expect(update).not.toHaveBeenCalled()
    expect(subscriptions).not.toHaveBeenCalled()
    element.play = vi.fn().mockRejectedValue(new Error("NotAllowedError"))
    emit("subscribed", audio)
    await Promise.resolve()
    expect(media.needsAudioGesture()).toBe(true)
    expect(update).toHaveBeenCalledOnce()
    unsubscribe()
    await media.disconnect()
  }
)

it.each([["web", BrowserRTCMedia], ["desktop", DesktopRTCMedia]] as const)(
  "%s cleans the audio container and permits rejoining even if SDK disconnect rejects",
  async (_platform, Adapter) => {
    const media = new Adapter()
    await media.connect(result(), vi.fn())
    const stopped = vi.fn()
    Object.assign(sdk.rooms[0].localParticipant, { trackPublications: new Map([["camera", { track: { stop: stopped } }]]) })
    sdk.rooms[0].disconnect.mockRejectedValueOnce(new Error("transport close failed"))
    await expect(media.disconnect()).rejects.toThrow("transport close failed")
    expect(stopped).toHaveBeenCalledOnce()
    expect(media.room).toBeNull()
    expect(document.querySelectorAll("[data-rtc-audio]")).toHaveLength(0)
    await media.connect(result(), vi.fn())
    expect(document.querySelectorAll("[data-rtc-audio]")).toHaveLength(1)
    await media.disconnect()
  }
)

it.each([
  ["web", BrowserRTCMedia, true], ["desktop", DesktopRTCMedia, true],
  ["web pending", BrowserRTCMedia, false], ["desktop pending", DesktopRTCMedia, false],
] as const)("%s fills silent microphone seats without more speaker events", async (_name, Adapter, ready) => {
  vi.useFakeTimers()
  try {
    const media = new Adapter()
    await media.connect(result(), vi.fn())
    const room = sdk.rooms[0]
    const peers = Array.from({ length: 33 }, (_, i) => ({
      identity: `peer-${i}`, videoTrackPublications: new Map(),
      audioTrackPublications: new Map([["mic", {
        source: "microphone", isMuted: false, isDesired: false, isSubscribed: ready,
        setSubscribed(value: boolean) { this.isDesired = value },
      }]]),
    }))
    peers.forEach(p => room.remoteParticipants.set(p.identity, p))
    room.emit("published")
    vi.advanceTimersByTime(ready ? 400 : 1500)
    Object.assign(room, {activeSpeakers: peers.slice(16)})
    room.emit("active-speakers")
    const revision = media.getSnapshot()
    const desired = () => peers.filter(p => p.audioTrackPublications.get("mic")!.isDesired)
    expect(desired().filter(p => Number(p.identity.slice(5)) >= 16)).toHaveLength(2)
    room.emit("active-speakers")
    expect(media.getSnapshot()).toBe(revision)
    vi.advanceTimersByTime(11000)
    expect(desired()).toHaveLength(16)
    expect(desired().every(p => Number(p.identity.slice(5)) >= 16)).toBe(true)
    expect(media.getSnapshot()).toBe(revision)
    expect(vi.getTimerCount()).toBe(0)
    Object.assign(room, {activeSpeakers: peers.slice(0, 17)})
    room.emit("active-speakers")
    expect(vi.getTimerCount()).toBe(1)
    Object.assign(room.localParticipant, { permissions: { canSubscribe: false } })
    room.emit("published")
    expect(vi.getTimerCount()).toBe(0)
    const frozenSelection = desired().map(p => p.identity)
    vi.advanceTimersByTime(2000)
    expect(desired().map(p => p.identity)).toEqual(frozenSelection)
    Object.assign(room.localParticipant, { permissions: { canSubscribe: true } })
    room.emit("published")
    expect(vi.getTimerCount()).toBe(0)
    Object.assign(room, {activeSpeakers: peers.slice(16)})
    room.emit("active-speakers")
    expect(vi.getTimerCount()).toBe(1)
    await media.disconnect()
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

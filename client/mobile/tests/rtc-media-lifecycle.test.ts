import { applyRTCSubscriptions } from "../../shared/rtc-subscriptions.ts"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import { AudioFocusManager } from "../src/domain/audio/audio-focus.ts"
import {
  rtcMediaFailure,
  rtcSDKConnectOptions,
  rtcSDKReconnectPolicy,
} from "../../shared/rtc-media-recovery.ts"

const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}
const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
async function harness(platform: "native" | "web", nativeSystem: any = null) {
  const source = await readFile(
    new URL(`../src/features/rtc/rtc-media.${platform}.ts`, import.meta.url),
    "utf8",
  )
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText
  const focus = new AudioFocusManager()
  const rooms: any[] = []
  const events: string[] = []
  const plans: (() => Promise<void>)[] = []
  const cameraPlans: (() => Promise<void>)[] = []
  const audioPlans: (() => Promise<void>)[] = []
  const audioElements: any[] = []
  const cameraCalls: { room: Room; enabled: boolean }[] = []
  class Room {
    options: any
    remoteParticipants = new Map()
    callbacks = new Map<string, Function[]>()
    connectOptions: any
    disconnected = false
    canPlaybackAudio = false
    audioStarts = 0
    async startAudio() {
      this.audioStarts++
      await audioPlans.shift()?.()
      this.canPlaybackAudio = true
      this.emit("AudioPlaybackStatusChanged")
    }
    localParticipant = {
      setCameraEnabled: async (enabled: boolean) => {
        cameraCalls.push({ room: this, enabled })
        await cameraPlans.shift()?.()
      },
    }
    constructor(options: any) {
      this.options = options
      rooms.push(this)
    }
    on(event: string, fn: Function) {
      this.callbacks.set(event, [...(this.callbacks.get(event) ?? []), fn])
    }
    removeAllListeners() {
      this.callbacks.clear()
    }
    emit(event: string, ...args: unknown[]) {
      for (const fn of this.callbacks.get(event) ?? []) fn(...args)
    }
    async connect(_url: string, _token: string, options: any) {
      this.connectOptions = options
      await plans.shift()?.()
    }
    async disconnect() {
      this.disconnected = true
    }
  }
  const exports: any = {}
  const eventNames = new Proxy({} as Record<string, string>, {
    get: (_target, key) => String(key),
  })
  runInNewContext(compiled, {
    exports,
    crypto: { getRandomValues() {} },
    document: { body: { append(element: any) { audioElements.push(element) } } },
    require: (name: string) => {
      if (name.endsWith("shared/rtc-subscriptions"))
        return { applyRTCSubscriptions }
      if (name === "@/domain/audio/audio-focus") return { audioFocus: focus }
      if (name.endsWith("shared/rtc-media-recovery"))
        return { rtcMediaFailure, rtcSDKConnectOptions, rtcSDKReconnectPolicy }
      if (name === "expo-modules-core")
        return { requireOptionalNativeModule: () => nativeSystem }
      if (name === "react-native") return { Platform: { OS: "android" } }
      if (name === "expo-crypto") return {}
      if (name === "@livekit/react-native-webrtc")
        return {
          mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) },
        }
      if (name === "@livekit/react-native")
        return {
          registerGlobals() {},
          AndroidAudioTypePresets: { communication: {} },
          AudioSession: {
            configureAudio: async () => {
              events.push("configure")
            },
            startAudioSession: async () => {
              events.push("start")
            },
            stopAudioSession: async () => {
              events.push("stop")
            },
            selectAudioOutput: async (id: string) => { events.push("route:" + id) },
          },
        }
      if (name === "livekit-client") return { Room, RoomEvent: eventNames }
      throw new Error(name)
    },
  })
  const result = {
    livekit_url: "wss://rtc.test",
    token: "opaque",
    connection_id: "connection",
    expires_at: new Date(Date.now() + 20000).toISOString(),
    snapshot: { server_time: new Date().toISOString() },
  }
  return {
    media: new exports.MobileRTCMedia(),
    focus,
    rooms,
    plans,
    cameraPlans,
    cameraCalls,
    audioPlans,
    audioElements,
    events,
    result,
  }
}

for (const platform of ["native", "web"] as const) {
  test(`${platform}: background camera shutdown waits for a pending enable and leaves capture off`, async () => {
    const h = await harness(platform)
    await h.media.connect(h.result, () => {})
    const gate = deferred()
    h.cameraPlans.push(() => gate.promise)
    const enabling = h.media.camera(true)
    await flush()
    const disabling = h.media.camera(false)
    await flush()
    assert.deepEqual(
      h.cameraCalls.map((call) => call.enabled),
      [true],
    )
    gate.resolve()
    await Promise.all([enabling, disabling])
    assert.deepEqual(
      h.cameraCalls.map((call) => call.enabled),
      [true, false],
    )
    await h.media.disconnect()
  })
  test(`${platform}: queued camera changes cannot capture on a replacement Room`, async () => {
    const h = await harness(platform)
    await h.media.connect(h.result, () => {})
    const oldRoom = h.media.room
    const gate = deferred()
    h.cameraPlans.push(() => gate.promise)
    const enabling = h.media.camera(true)
    await flush()
    const queued = h.media.camera(true)
    const closing = h.media.disconnect()
    gate.resolve()
    await closing
    await h.media.connect(h.result, () => {})
    await Promise.all([enabling, queued])
    assert.equal(h.cameraCalls.length, 1)
    assert.equal(h.cameraCalls[0].room, oldRoom)
    assert.notEqual(h.media.room, oldRoom)
    await h.media.disconnect()
  })
  test(`${platform}: speaker changes refresh the visible video layout`, async () => {
    const h = await harness(platform)
    await h.media.connect(h.result, () => {})
    const previous = h.media.getSnapshot()
    h.rooms[0].emit("ActiveSpeakersChanged")
    assert.ok(h.media.getSnapshot() > previous)
    await h.media.disconnect()
  })
  test(`${platform}: shutdown during cleanup cannot create a late Room`, async () => {
    const h = await harness(platform)
    const pending = h.media
      .connect(h.result, () => {})
      .catch((error: any) => error)
    await h.media.disconnect()
    assert.equal((await pending).code, "media_cancelled")
    assert.equal(h.rooms.length, 0)
  })
  test(`${platform}: initial signal errors are classified and release tracks/audio focus`, async () => {
    const h = await harness(platform)
    let callbacks = 0
    h.plans.push(async () => {
      h.rooms[0].emit("Disconnected")
      throw { reasonName: "InternalError", context: { status: 503 } }
    })
    await assert.rejects(
      h.media.connect(h.result, () => {
        callbacks++
      }),
      { code: "media_retry" },
    )
    assert.equal(callbacks, 0)
    assert.equal(h.rooms[0].disconnected, true)
    assert.equal(h.focus.callActive(), false)
    assert.equal(h.rooms[0].connectOptions.maxRetries, 0)
    if (platform === "web")
      assert.equal(h.rooms[0].options.publishDefaults.videoCodec, "h264")
  })
  test(`${platform}: SDK recovery events come only from the active Room`, async () => {
    const h = await harness(platform)
    const states: string[] = []
    let disconnected = 0
    await h.media.connect(
      h.result,
      () => {
        disconnected++
      },
      (state: string) => states.push(state),
    )
    h.rooms[0].emit("SignalReconnecting")
    h.rooms[0].emit("Reconnected")
    assert.deepEqual(states, ["reconnecting", "reconnected"])
    await h.media.disconnect()
    h.rooms[0].emit("Disconnected")
    assert.equal(disconnected, 0)
  })
  test(`${platform}: old connect resolution cannot disconnect a replacement Room`, async () => {
    const h = await harness(platform)
    const gate = deferred()
    h.plans.push(() => gate.promise)
    const old = h.media.connect(h.result, () => {}).catch((error: any) => error)
    await flush()
    await h.media.disconnect()
    await h.media.connect(h.result, () => {})
    gate.resolve()
    assert.equal((await old).code, "media_cancelled")
    assert.equal(h.media.room, h.rooms[1])
    assert.equal(h.rooms[1].disconnected, false)
    await h.media.disconnect()
    assert.equal(h.focus.callActive(), false)
  })
}

test("native: logout while waiting for recording cleanup releases the call reservation before audio setup", async () => {
  const h = await harness("native")
  const gate = deferred()
  await h.focus.acquire("recording", () => gate.promise)
  const pending = h.media
    .connect(h.result, () => {})
    .catch((error: any) => error)
  await flush()
  await h.media.disconnect()
  gate.resolve()
  assert.equal((await pending).code, "media_cancelled")
  assert.equal(h.rooms.length, 0)
  assert.equal(h.focus.callActive(), false)
  assert.deepEqual(h.events, [])
})

for (const failure of ["unavailable", "rejected"] as const) {
  test(`native: Bluetooth/system route ${failure} falls back to SDK output`, async () => {
    const h = await harness("native", { setSpeakerAsync: async () => {
      if (failure === "rejected") throw new Error("route disconnected")
      return false
    } })
    await h.media.connect(h.result, () => {})
    await h.media.speaker(true)
    await h.media.speaker(false)
    assert.deepEqual(h.events.filter(e => e.startsWith("route:")), ["route:speaker", "route:earpiece"])
    await h.media.disconnect()
  })
}

test("native: successful Telecom route does not also override it through SDK", async () => {
  const h = await harness("native", { setSpeakerAsync: async () => true })
  await h.media.connect(h.result, () => {})
  await h.media.speaker(true)
  assert.equal(h.events.some(e => e.startsWith("route:")), false)
  await h.media.disconnect()
})

test("native: late route failure cannot change the replacement call audio output", async () => {
  let finish!: (result: boolean) => void
  const h = await harness("native", { setSpeakerAsync: () => new Promise(resolve => { finish = resolve }) })
  await h.media.connect(h.result, () => {})
  const routing = h.media.speaker(true)
  await flush()
  await h.media.disconnect()
  await h.media.connect(h.result, () => {})
  finish(false)
  await routing
  assert.equal(h.events.some(e => e.startsWith("route:")), false)
  await h.media.disconnect()
})

test("native: a delayed older route failure cannot override the latest speaker choice", async () => {
  let finish!: (result: boolean) => void
  let requests = 0
  const h = await harness("native", {
    setSpeakerAsync: () => ++requests === 1
      ? new Promise(resolve => { finish = resolve })
      : Promise.resolve(false),
  })
  await h.media.connect(h.result, () => {})
  const older = h.media.speaker(true)
  await h.media.speaker(false)
  finish(false)
  await older
  assert.deepEqual(h.events.filter(e => e.startsWith("route:")), ["route:earpiece"])
  await h.media.disconnect()
})

test("native: routing without an active call does not change system audio", async () => {
  let requests = 0
  const h = await harness("native", { setSpeakerAsync: async () => { requests++; return false } })
  await h.media.speaker(true)
  assert.equal(requests, 0)
  assert.deepEqual(h.events, [])
})


test("web: rejected autoplay exposes a gesture and room.startAudio restores playback", async () => {
  const h = await harness("web")
  try {
    await h.media.connect(h.result, () => {})
    let updates = 0
    const unsubscribe = h.media.subscribe(() => updates++)
    const element = { play: async () => { throw new Error("NotAllowedError") }, remove() {} }
    h.rooms[0].emit("TrackSubscribed", { kind: "audio", attach: () => element })
    await flush()
    assert.equal(h.media.needsAudioGesture(), true)
    assert.ok(updates > 0)
    await h.media.resumeAudio()
    assert.equal(h.rooms[0].audioStarts, 1)
    assert.equal(h.media.needsAudioGesture(), false)
    unsubscribe()
  } finally { await h.media.disconnect() }
})
test("web: failed audio gesture stays available for another attempt", async () => {
  const h = await harness("web")
  try {
    await h.media.connect(h.result, () => {})
    h.rooms[0].emit("AudioPlaybackStatusChanged")
    assert.equal(h.media.needsAudioGesture(), true)
    h.audioPlans.push(async () => { throw new Error("still blocked") })
    await assert.rejects(h.media.resumeAudio())
    assert.equal(h.media.needsAudioGesture(), true)
    await h.media.resumeAudio()
    assert.equal(h.media.needsAudioGesture(), false)
  } finally { await h.media.disconnect() }
})
test("web: stale autoplay rejection and gesture completion cannot affect a replacement Room", async () => {
  const h = await harness("web")
  try {
    await h.media.connect(h.result, () => {})
    let reject!: (error: Error) => void
    const element = { play: () => new Promise((_resolve, fail) => { reject = fail }), remove() {} }
    h.rooms[0].emit("TrackSubscribed", { kind: "audio", attach: () => element })
    const gate = deferred()
    h.audioPlans.push(() => gate.promise)
    const resuming = h.media.resumeAudio()
    await h.media.disconnect()
    await h.media.connect(h.result, () => {})
    assert.equal(h.media.needsAudioGesture(), false)
    reject(new Error("old playback blocked"))
    await flush()
    assert.equal(h.media.needsAudioGesture(), false)
    h.rooms[1].emit("AudioPlaybackStatusChanged")
    assert.equal(h.media.needsAudioGesture(), true)
    gate.resolve()
    await resuming; await flush()
    assert.equal(h.media.needsAudioGesture(), true)
    await h.media.disconnect()
    assert.equal(h.media.needsAudioGesture(), false)
  } finally { await h.media.disconnect() }
})

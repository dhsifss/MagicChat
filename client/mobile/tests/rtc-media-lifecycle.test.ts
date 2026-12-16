import { applyRTCAudioSubscriptions, applyRTCSubscriptions, rtcCameraPublishOptions, rtcMicrophonePublishOptions, RTCAudioSubscriptions } from "@chaitin/magicmeet/rtc-subscriptions"
import assert from "node:assert/strict"
import { RTCAudioPlayback } from "@chaitin/magicmeet/rtc-audio-playback"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import { AudioFocusManager } from "../src/domain/audio/audio-focus.ts"
import {
  rtcMediaFailure,
  rtcSDKConnectOptions,
  rtcSDKReconnectPolicy,
} from "@chaitin/magicmeet/rtc-media-recovery"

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
      setMicrophoneEnabled: async (enabled: boolean, capture: unknown, publish: unknown) => {
        events.push(JSON.stringify({microphone: enabled, capture, publish}))
      },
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
      if(name==="expo-clipboard")return {setStringAsync:async()=>{}}
      if(name==="@chaitin/magicmeet/participant")return {participantID:(v:any)=>v.principal_id??v.user_id,participantMatches:(v:any,id:string)=>v.principal_id===id||v.user_id===id}

      if (name.endsWith("magicmeet/rtc-audio-playback")) return { RTCAudioPlayback }
      if (name.endsWith("magicmeet/rtc-subscriptions"))
        return { applyRTCAudioSubscriptions, applyRTCSubscriptions, rtcCameraPublishOptions, rtcMicrophonePublishOptions, RTCAudioSubscriptions }
      if (name === "@/domain/audio/audio-focus") return { audioFocus: focus }
      if (name.endsWith("magicmeet/rtc-media-recovery"))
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
  test(platform + ": microphone uses the speech budget", async () => {
    const h = await harness(platform)
    await h.media.connect(h.result, () => {})
    await h.media.microphone(true)
    assert.ok(h.events.includes(JSON.stringify({microphone: true, publish: rtcMicrophonePublishOptions()})))
    await h.media.disconnect()
  })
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
    h.rooms[0].activeSpeakers = [{ identity: "speaker" }]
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
    const element = { play: async () => { throw new Error("NotAllowedError") }, pause() {}, remove() {} }
    h.rooms[0].emit("TrackSubscribed", { kind: "audio", attach: () => element, detach: () => [] })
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
    const element = { play: () => new Promise((_resolve, fail) => { reject = fail }), pause() {}, remove() {} }
    h.rooms[0].emit("TrackSubscribed", { kind: "audio", attach: () => element, detach: () => [] })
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

for (const platform of ["native", "web"] as const) {
  test(platform + ": SDK disconnect failure still releases audio focus and allows rejoin", async () => {
    const h = await harness(platform)
    await h.media.connect(h.result, () => {})
    let stopped=0
    h.rooms[0].localParticipant.trackPublications=new Map([["camera",{track:{stop(){stopped++}}}]])
    h.rooms[0].disconnect = async () => { throw new Error("transport close failed") }
    await assert.rejects(h.media.disconnect(), /transport close failed/)
    assert.equal(stopped,1)
    assert.equal(h.focus.callActive(), false)
    assert.equal(h.media.room, null)
    if (platform === "native") assert.ok(h.events.includes("stop"))
    await h.media.connect(h.result, () => {})
    assert.equal(h.focus.callActive(), true)
    await h.media.disconnect()
  })
}

test("web: unsubscribing audio removes its element before leaving the meeting", async () => {
  const h=await harness("web")
  await h.media.connect(h.result,()=>{})
  const element={remove(){removed++},pause(){},play:async()=>{}}
  let removed=0
  const track={kind:"audio",attach:()=>element,detach:()=>[]}
  for(const handler of h.rooms[0].callbacks.get("TrackSubscribed")??[]) handler(track)
  for(const handler of h.rooms[0].callbacks.get("TrackUnsubscribed")??[]) handler(track)
  assert.equal(removed,1)
  await h.media.disconnect()
  assert.equal(removed,1)
})

for (const platform of ["native", "web"] as const) {
  test(platform + ": speaker level updates do not rescan video or redraw unchanged speaker identities", async () => {
    const h=await harness(platform)
    await h.media.connect(h.result,()=>{})
    const room=h.rooms[0], originalValues=room.remoteParticipants.values.bind(room.remoteParticipants)
    let scans=0
    room.remoteParticipants.values=()=>{scans++;return originalValues()}
    const before=h.media.getSnapshot()
    room.activeSpeakers=[{identity:"speaker",audioLevel:0.2}]
    room.emit("ActiveSpeakersChanged")
    assert.equal(h.media.getSnapshot(),before+1)
    room.activeSpeakers=[{identity:"speaker",audioLevel:0.8}]
    room.emit("ActiveSpeakersChanged")
    assert.equal(h.media.getSnapshot(),before+1)
    assert.equal(scans,0)
    room.activeSpeakers=[];room.emit("ActiveSpeakersChanged")
    assert.equal(h.media.getSnapshot(),before+2)
    await h.media.disconnect()
  })
}

for (const platform of ["native", "web"] as const) {
  test(`${platform}: overloaded audio fills all seats without additional metadata`, async t => {
    t.mock.timers.enable({apis: ["Date", "setTimeout"], now: 10000})
    const h = await harness(platform)
    await h.media.connect(h.result, () => {})
    const room = h.rooms[0]
    const peers = Array.from({length: 33}, (_, i) => ({
      identity: `peer-${i}`, videoTrackPublications: new Map(),
      audioTrackPublications: new Map([["mic", {
        source: "microphone", isMuted: false, isDesired: false, isSubscribed: true,
        setSubscribed(value: boolean) { this.isDesired = value },
      }]]),
    }))
    peers.forEach(p => room.remoteParticipants.set(p.identity, p))
    room.emit("TrackPublished")
    t.mock.timers.tick(400)
    room.activeSpeakers = peers.slice(16)
    room.emit("ActiveSpeakersChanged")
    const revision = h.media.getSnapshot()
    for (let i=0; i<8; i++) t.mock.timers.tick(400)
    const selected = peers.filter(p => p.audioTrackPublications.get("mic")!.isDesired)
    assert.equal(selected.length, 16)
    assert.ok(selected.every(p => Number(p.identity.slice(5)) >= 16))
    assert.equal(h.media.getSnapshot(), revision)
    room.activeSpeakers = peers.slice(0, 17)
    room.emit("ActiveSpeakersChanged")
    await h.media.disconnect()
    const after = peers.map(p => p.audioTrackPublications.get("mic")!.isDesired)
    t.mock.timers.tick(10000)
    assert.deepEqual(peers.map(p => p.audioTrackPublications.get("mic")!.isDesired), after)
  })
}

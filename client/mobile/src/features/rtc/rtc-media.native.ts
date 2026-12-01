import { applyRTCSubscriptions } from "../../../../shared/rtc-subscriptions"
import {
  rtcMediaFailure,
  rtcSDKConnectOptions,
  rtcSDKReconnectPolicy,
  type RTCMediaEvent,
} from "../../../../shared/rtc-media-recovery"
import { audioFocus, type AudioFocusLease } from "@/domain/audio/audio-focus"
import { requireOptionalNativeModule } from "expo-modules-core"
import {
  AudioSession,
  AndroidAudioTypePresets,
  registerGlobals,
} from "@livekit/react-native"
import { mediaDevices } from "@livekit/react-native-webrtc"
import * as Crypto from "expo-crypto"
import { Room, RoomEvent } from "livekit-client"
import { Platform } from "react-native"
import type { RTCJoinResult, RTCMediaPort } from "../../../../shared/rtc"

if (!globalThis.crypto?.getRandomValues)
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: {
      ...globalThis.crypto,
      getRandomValues: Crypto.getRandomValues,
      randomUUID: Crypto.randomUUID,
    },
  })
registerGlobals()

export class MobileRTCMedia implements RTCMediaPort {
  private focus: AudioFocusLease | undefined
  private disconnecting: Promise<void> | undefined
  private cameraQueue = Promise.resolve()
  private connectionGeneration = 0
  private routeGeneration = 0
  private visibleVideos: string[] = []
  private subscriptionsReady = false
  room: Room | null = null
  private listeners = new Set<() => void>()
  private revision = 0
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }
  getSnapshot = () => this.revision
  needsAudioGesture = () => false
  async resumeAudio() {}
  private changed = () => {
    this.updateSubscriptions()
    this.revision++
    this.listeners.forEach((fn) => fn())
  }
  async requestPermissions(video: boolean) {
    const focus = await audioFocus.acquire("call", async () => {})
    try {
      await focus.run(async () => {
        const stream = await mediaDevices.getUserMedia({ audio: true, video })
        stream.getTracks().forEach((t) => t.stop())
      })
    } finally {
      focus.release()
    }
  }
  async connect(
    result: RTCJoinResult,
    onDisconnect: () => void,
    onStateChange?: (event: RTCMediaEvent) => void,
  ) {
    const closing = this.disconnect()
    const generation = this.connectionGeneration
    await closing
    if (generation !== this.connectionGeneration)
      throw rtcMediaFailure({ reasonName: "Cancelled" })
    let established = false
    let ownedFocus: AudioFocusLease | undefined
    const focus = await audioFocus.acquire("call", async () => {
      if (ownedFocus && this.focus === ownedFocus) await this.disconnect()
    })
    ownedFocus = focus
    if (generation !== this.connectionGeneration) {
      focus.release()
      throw rtcMediaFailure({ reasonName: "Cancelled" })
    }
    this.focus = focus
    try {
      await focus.run(async () => {
        await AudioSession.configureAudio({
          android: { audioTypeOptions: AndroidAudioTypePresets.communication },
          ios: { defaultOutput: "earpiece" },
        })
        await AudioSession.startAudioSession()
      })
      if (!focus.current() || generation !== this.connectionGeneration)
        throw rtcMediaFailure({ reasonName: "Cancelled" })
      const room = new Room({
        reconnectPolicy: rtcSDKReconnectPolicy,
        adaptiveStream: true,
        dynacast: true,
        videoCaptureDefaults: { resolution: { width: 640, height: 360 } },
      })
      this.subscriptionsReady = false
      this.room = room

      for (const event of [
        RoomEvent.ParticipantConnected,
        RoomEvent.ParticipantDisconnected,
        RoomEvent.TrackPublished,
        RoomEvent.TrackUnpublished,
        RoomEvent.ParticipantPermissionsChanged,
        RoomEvent.TrackSubscribed,
        RoomEvent.TrackUnsubscribed,
        RoomEvent.TrackMuted,
        RoomEvent.TrackUnmuted,
        RoomEvent.LocalTrackPublished,
        RoomEvent.LocalTrackUnpublished,
        RoomEvent.ActiveSpeakersChanged,
        RoomEvent.Reconnecting,
        RoomEvent.Reconnected,
      ])
        room.on(event, this.changed)
      room.on(RoomEvent.Reconnecting, () => {
        if (this.room === room && established) onStateChange?.("reconnecting")
      })
      room.on(RoomEvent.SignalReconnecting, () => {
        if (this.room === room && established) onStateChange?.("reconnecting")
      })
      room.on(RoomEvent.Reconnected, () => {
        if (this.room === room && established) onStateChange?.("reconnected")
      })
      room.on(RoomEvent.Disconnected, () => {
        if (this.room === room && established) {
          onDisconnect()
          void this.disconnect().catch(() => undefined)
        }
      })
      await room.connect(
        result.livekit_url,
        result.token!,
        rtcSDKConnectOptions(result),
      )
      if (this.room !== room || generation !== this.connectionGeneration)
        throw rtcMediaFailure({ reasonName: "Cancelled" })
      established = true
      this.subscriptionsReady = true
      this.changed()
    } catch (error) {
      if (generation === this.connectionGeneration) await this.disconnect()
      throw error &&
        typeof error === "object" &&
        "code" in error &&
        typeof error.code === "string"
        ? error
        : rtcMediaFailure(error)
    }
  }
  async disconnect() {
    this.connectionGeneration++
    if (this.disconnecting) return this.disconnecting
    this.disconnecting = this.disconnectMedia().finally(() => {
      this.disconnecting = undefined
    })
    return this.disconnecting
  }
  private async disconnectMedia() {
    const focus = this.focus
    this.focus = undefined
    const room = this.room
    this.room = null
    if (room) {
      room.removeAllListeners()
      await room.disconnect(true)
    }
    try {
      if (focus) await AudioSession.stopAudioSession()
    } finally {
      focus?.release()
    }
    this.changed()
  }
  async microphone(enabled: boolean) {
    const room = this.room
    await this.focus?.run(async () => {
      await room?.localParticipant.setMicrophoneEnabled(enabled)
    })
    this.changed()
  }
  async camera(enabled: boolean) {
    const room = this.room
    this.cameraQueue = this.cameraQueue
      .catch(() => undefined)
      .then(async () => {
        if (this.room !== room) return
        await this.focus?.run(async () => {
          await room?.localParticipant.setCameraEnabled(enabled)
        })
        this.changed()
      })
    await this.cameraQueue
  }
  async screen(_enabled: boolean) {
    throw new Error("当前设备暂不支持屏幕共享")
  }
  setVisibleVideos(identities: string[]) {
    this.visibleVideos = [...new Set(identities.filter(Boolean))].slice(0, 4)
    this.updateSubscriptions()
  }
  private updateSubscriptions() {
    if (
      !this.subscriptionsReady ||
      !this.room ||
      this.room.localParticipant?.permissions?.canSubscribe === false
    )
      return
    applyRTCSubscriptions(
      this.room.remoteParticipants.values(),
      this.visibleVideos,
      4,
    )
  }
  async speaker(enabled: boolean) {
    const room = this.room
    if (!room) return
    const generation = this.connectionGeneration
    const route = ++this.routeGeneration
    if (Platform.OS === "android") {
      const system = requireOptionalNativeModule<{
        setSpeakerAsync?(enabled: boolean): Promise<boolean>
      }>("MagicChatRTCSystem")
      const selected = await system
        ?.setSpeakerAsync?.(enabled)
        .catch(() => false)
      if (
        this.room !== room ||
        this.connectionGeneration !== generation ||
        this.routeGeneration !== route
      )
        return
      if (selected) return
    }

    await AudioSession.selectAudioOutput(
      Platform.OS === "ios"
        ? enabled
          ? "force_speaker"
          : "default"
        : enabled
          ? "speaker"
          : "earpiece",
    )
  }
}

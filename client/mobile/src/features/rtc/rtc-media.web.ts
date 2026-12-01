import { applyRTCSubscriptions } from "../../../../shared/rtc-subscriptions"
import {
  rtcMediaFailure,
  rtcSDKConnectOptions,
  rtcSDKReconnectPolicy,
  type RTCMediaEvent,
} from "../../../../shared/rtc-media-recovery"
import { audioFocus, type AudioFocusLease } from "@/domain/audio/audio-focus"
import { Room, RoomEvent } from "livekit-client"
import type { RTCJoinResult, RTCMediaPort } from "../../../../shared/rtc"
export class MobileRTCMedia implements RTCMediaPort {
  private focus: AudioFocusLease | undefined
  private disconnecting: Promise<void> | undefined
  private cameraQueue = Promise.resolve()
  private connectionGeneration = 0
  private visibleVideos: string[] = []
  private subscriptionsReady = false
  private audioBlocked = false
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
  private changed = () => {
    this.updateSubscriptions()
    this.revision++
    this.listeners.forEach((fn) => fn())
  }
  private audio: HTMLMediaElement[] = []
  async requestPermissions(video: boolean) {
    const focus = await audioFocus.acquire("call", async () => {})
    try {
      await focus.run(async () => {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: true,
          video,
        })
        stream.getTracks().forEach((t) => t.stop())
      })
    } finally {
      focus.release()
    }
  }
  async connect(
    j: RTCJoinResult,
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
    const room = new Room({
      publishDefaults: { videoCodec: "h264", backupCodec: false },
      reconnectPolicy: rtcSDKReconnectPolicy,
      adaptiveStream: true,
      dynacast: true,
    })
    this.subscriptionsReady = false
    this.room = room

    room.on(RoomEvent.TrackSubscribed, (track) => {
      if (this.room !== room) return
      if (track.kind === "audio") {
        const el = track.attach()
        this.audio.push(el)
        document.body.append(el)
        void el.play().catch(() => {
          if (this.room !== room) return
          this.audioBlocked = true
          this.changed()
        })
      }
      this.changed()
    })
    room.on(RoomEvent.AudioPlaybackStatusChanged, () => {
      if (this.room !== room) return
      this.audioBlocked = !room.canPlaybackAudio
      this.changed()
    })
    for (const e of [
      RoomEvent.ActiveSpeakersChanged,
      RoomEvent.ParticipantConnected,
      RoomEvent.ParticipantDisconnected,
      RoomEvent.TrackPublished,
      RoomEvent.TrackUnpublished,
      RoomEvent.ParticipantPermissionsChanged,
      RoomEvent.TrackUnsubscribed,
      RoomEvent.TrackMuted,
      RoomEvent.TrackUnmuted,
      RoomEvent.LocalTrackPublished,
      RoomEvent.LocalTrackUnpublished,
    ])
      room.on(e, this.changed)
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
    try {
      await room.connect(j.livekit_url, j.token!, rtcSDKConnectOptions(j))
      if (this.room !== room || generation !== this.connectionGeneration)
        throw rtcMediaFailure({ reasonName: "Cancelled" })
      established = true
      this.subscriptionsReady = true
      this.changed()
    } catch (error) {
      if (this.room === room) await this.disconnect()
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
    this.audio.forEach((el) => el.remove())
    this.audio = []
    this.audioBlocked = false
    focus?.release()
    this.changed()
  }
  async microphone(v: boolean) {
    await this.room?.localParticipant.setMicrophoneEnabled(v)
    this.changed()
  }
  async camera(v: boolean) {
    const room = this.room
    this.cameraQueue = this.cameraQueue
      .catch(() => undefined)
      .then(async () => {
        if (this.room !== room) return
        await room?.localParticipant.setCameraEnabled(v)
        this.changed()
      })
    await this.cameraQueue
  }
  async screen(_v: boolean) {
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
  async speaker(_v: boolean) {}
  needsAudioGesture() {
    return this.audioBlocked
  }
  async resumeAudio() {
    const room = this.room
    if (!room) return
    try {
      await room.startAudio()
      if (this.room !== room) return
      this.audioBlocked = !room.canPlaybackAudio
      this.changed()
    } catch (error) {
      if (this.room === room) {
        this.audioBlocked = true
        this.changed()
      }
      throw error
    }
  }
}

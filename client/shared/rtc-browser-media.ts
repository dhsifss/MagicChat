import { RTCScreenAudio } from "./rtc-screen-audio"
import { applyRTCSubscriptions } from "./rtc-subscriptions"
import {
  rtcMediaFailure,
  rtcSDKConnectOptions,
  rtcSDKReconnectPolicy,
  type RTCMediaEvent,
} from "./rtc-media-recovery"
import { Room, RoomEvent, Track, type RemoteTrack } from "livekit-client"
import type { RTCJoinResult, RTCMediaPort } from "./rtc"

export class BrowserRTCMedia implements RTCMediaPort {
  private disconnecting: Promise<void> | undefined
  private connectionGeneration = 0
  private visibleVideos: string[] = []
  private subscriptionsReady = false
  room: Room | null = null
  private root: HTMLElement | null = null
  private listeners = new Set<() => void>()
  private revision = 0
  private audible = false
  private screenPolicy = new RTCScreenAudio()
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
    this.listeners.forEach((l) => l())
  }
  async requestPermissions(video: boolean) {
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error("当前环境不支持通话，请使用 HTTPS 和受支持的浏览器")
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video,
    })
    stream.getTracks().forEach((t) => t.stop())
  }
  async connect(
    result: RTCJoinResult,
    onDisconnect: () => void,
    onStateChange?: (event: RTCMediaEvent) => void,
    onScreenShareChange?: (enabled: boolean) => void,
  ) {
    const closing = this.disconnect()
    const generation = this.connectionGeneration
    await closing
    if (generation !== this.connectionGeneration)
      throw rtcMediaFailure({ reasonName: "Cancelled" })
    let established = false
    const room = new Room({
      publishDefaults: { videoCodec: "h264", backupCodec: false },
      reconnectPolicy: rtcSDKReconnectPolicy,
      adaptiveStream: true,
      dynacast: true,
      stopLocalTrackOnUnpublish: true,
      videoCaptureDefaults: { resolution: { width: 640, height: 360 } },
    })
    this.screenPolicy = new RTCScreenAudio()
    this.subscriptionsReady = false
    this.room = room

    this.root = document.createElement("div")
    this.root.dataset.rtcAudio = "true"
    document.body.append(this.root)
    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
      if (this.room !== room) return
      if (track.kind === Track.Kind.Audio) {
        const el = track.attach()
        el.autoplay = true
        this.root?.append(el)
        void el.play().catch(() => {
          if (this.room !== room) return
          this.audible = true
          this.changed()
        })
      }
      this.changed()
    })
    room.on(RoomEvent.TrackUnsubscribed, (track) => {
      track.detach().forEach((el) => el.remove())
      this.changed()
    })
    for (const event of [
      RoomEvent.ParticipantConnected,
      RoomEvent.ParticipantDisconnected,
      RoomEvent.TrackPublished,
      RoomEvent.TrackUnpublished,
      RoomEvent.ParticipantPermissionsChanged,
      RoomEvent.LocalTrackPublished,
      RoomEvent.LocalTrackUnpublished,
      RoomEvent.TrackMuted,
      RoomEvent.TrackUnmuted,
      RoomEvent.ActiveSpeakersChanged,
      RoomEvent.Reconnecting,
      RoomEvent.Reconnected,
      RoomEvent.LocalTrackSubscribed,
    ])
      room.on(event, this.changed)
    for (const event of [
      RoomEvent.LocalTrackPublished,
      RoomEvent.LocalTrackUnpublished,
      RoomEvent.TrackMuted,
      RoomEvent.TrackUnmuted,
    ]) {
      room.on(event, () => {
        if (this.room === room && established)
          onScreenShareChange?.(this.isScreenSharing())
      })
    }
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
    const root = this.root
    this.root = null
    const room = this.room
    this.room = null
    if (room) {
      room.removeAllListeners()
      await room.disconnect(true)
    }
    root?.remove()
    this.audible = false
    this.changed()
  }
  async microphone(enabled: boolean) {
    if (!this.room) return
    await this.room.localParticipant.setMicrophoneEnabled(enabled)
    this.changed()
  }
  async camera(enabled: boolean) {
    if (!this.room) return
    await this.room.localParticipant.setCameraEnabled(enabled)
    this.changed()
  }
  private screenPort() {
    const room = this.room
    if (!room) return null
    const local = room.localParticipant
    return {
      stopAudio: () =>
        local.getTrackPublication(Track.Source.ScreenShareAudio)?.track?.stop(),
      removeAudio: async () => {
        const track = local.getTrackPublication(
          Track.Source.ScreenShareAudio,
        )?.track
        if (track) await local.unpublishTrack(track, true)
      },
      screen: (enabled: boolean, audio: boolean) =>
        local.setScreenShareEnabled(enabled, { audio }),
    }
  }
  async screenAudioAllowed(allowed: boolean) {
    const port = this.screenPort()
    if (port) await this.screenPolicy.setAllowed(port, allowed)
  }
  isScreenSharing() {
    return this.room?.localParticipant?.isScreenShareEnabled ?? false
  }
  async screen(enabled: boolean, audio = false) {
    const port = this.screenPort()
    if (!port) return
    await this.screenPolicy.screen(port, enabled, audio)
    this.changed()
  }
  setVisibleVideos(identities: string[]) {
    this.visibleVideos = [...new Set(identities.filter(Boolean))].slice(0, 9)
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
      9,
    )
  }
  needsAudioGesture() {
    return this.audible
  }
  async resumeAudio() {
    await this.room?.startAudio()
    this.audible = false
    this.changed()
  }
}

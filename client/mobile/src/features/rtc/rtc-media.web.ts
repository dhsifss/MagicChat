import type { RemoteParticipant } from "livekit-client";
import { RTCAudioPlayback } from "../../../../shared/rtc-audio-playback";
import {
  applyRTCSubscriptions,
  applyRTCAudioSubscriptions,
  rtcCameraPublishOptions,
  rtcMicrophonePublishOptions,
  RTCAudioSubscriptions,
} from "../../../../shared/rtc-subscriptions";
import {
  rtcMediaFailure,
  rtcSDKConnectOptions,
  rtcSDKReconnectPolicy,
  type RTCMediaEvent,
} from "../../../../shared/rtc-media-recovery";
import { audioFocus, type AudioFocusLease } from "@/domain/audio/audio-focus";
import { Room, RoomEvent } from "livekit-client";
import type { RTCJoinResult, RTCMediaPort } from "../../../../shared/rtc";
export class MobileRTCMedia implements RTCMediaPort {
  private focus: AudioFocusLease | undefined;
  private disconnecting: Promise<void> | undefined;
  private cameraQueue = Promise.resolve();
  private connectionGeneration = 0;
  private visibleVideos: string[] = [];
  private mainVideo: string | undefined;
  private subscriptionsReady = false;
  private audioParticipants: RemoteParticipant[] = [];
  private audioPolicy = new RTCAudioSubscriptions(() => this.updateAudioSubscriptions());
  private audioBlocked = false;
  room: Room | null = null;
  private listeners = new Set<() => void>();
  private revision = 0;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  getSnapshot = () => this.revision;
  private changed = () => {
    this.updateSubscriptions();
    this.notifyChanged();
  };
  private notifyChanged = () => {
    this.revision++;
    this.listeners.forEach((fn) => fn());
  };
  private audio: RTCAudioPlayback | null = null;
  async requestPermissions(video: boolean) {
    const focus = await audioFocus.acquire("call", async () => {});
    try {
      await focus.run(async () => {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: true,
          video,
        });
        stream.getTracks().forEach((t) => t.stop());
      });
    } finally {
      focus.release();
    }
  }
  async connect(
    j: RTCJoinResult,
    onDisconnect: () => void,
    onStateChange?: (event: RTCMediaEvent) => void,
  ) {
    const closing = this.disconnect();
    const generation = this.connectionGeneration;
    await closing;
    if (generation !== this.connectionGeneration)
      throw rtcMediaFailure({ reasonName: "Cancelled" });
    let established = false;
    let ownedFocus: AudioFocusLease | undefined;
    const focus = await audioFocus.acquire("call", async () => {
      if (ownedFocus && this.focus === ownedFocus) await this.disconnect();
    });
    ownedFocus = focus;
    if (generation !== this.connectionGeneration) {
      focus.release();
      throw rtcMediaFailure({ reasonName: "Cancelled" });
    }
    this.focus = focus;
    const room = new Room({
      publishDefaults: rtcCameraPublishOptions(),
      videoCaptureDefaults: {
        resolution: { width: 640, height: 360, frameRate: 15 },
      },
      reconnectPolicy: rtcSDKReconnectPolicy,
      adaptiveStream: true,
      dynacast: true,
    });
    this.subscriptionsReady = false;
    this.audioPolicy = new RTCAudioSubscriptions(() => this.updateAudioSubscriptions());
    this.room = room;
    const playback = new RTCAudioPlayback(document.body, () => {
      if (this.room !== room) return;
      this.audioBlocked = true;
      this.notifyChanged();
    });
    this.audio = playback;

    room.on(RoomEvent.TrackSubscribed, (track) => {
      if (this.room !== room) return;
      if (track.kind === "audio") {
        playback.attach(track);
        return;
      }
      this.changed();
    });
    room.on(RoomEvent.TrackUnsubscribed, (track) => {
      if (this.room !== room) return;
      if (track.kind === "audio") playback.detach(track);
      else track.detach().forEach((el) => el.remove());
    });
    room.on(RoomEvent.AudioPlaybackStatusChanged, () => {
      if (this.room !== room) return;
      this.audioBlocked = !room.canPlaybackAudio;
      this.changed();
    });
    let notifiedSpeakers: string[] = [];
    room.on(RoomEvent.ActiveSpeakersChanged, () => {
      if (this.room !== room) return;
      const speakers = room.activeSpeakers ?? [];
      const identities = speakers.map((p) => p.identity);
      if (
        identities.length === notifiedSpeakers.length &&
        identities.every((id, i) => id === notifiedSpeakers[i])
      )
        return;
      notifiedSpeakers = identities;
      this.updateAudioSubscriptions();
      this.notifyChanged();
    });
    for (const e of [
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
      room.on(e, this.changed);
    room.on(RoomEvent.Reconnecting, () => {
      if (this.room === room && established) onStateChange?.("reconnecting");
    });
    room.on(RoomEvent.SignalReconnecting, () => {
      if (this.room === room && established) onStateChange?.("reconnecting");
    });
    room.on(RoomEvent.Reconnected, () => {
      if (this.room === room && established) onStateChange?.("reconnected");
    });
    room.on(RoomEvent.Disconnected, () => {
      if (this.room === room && established) {
        onDisconnect();
        void this.disconnect().catch(() => undefined);
      }
    });
    try {
      await room.connect(j.livekit_url, j.token!, rtcSDKConnectOptions(j));
      if (this.room !== room || generation !== this.connectionGeneration)
        throw rtcMediaFailure({ reasonName: "Cancelled" });
      established = true;
      this.subscriptionsReady = true;
      this.changed();
    } catch (error) {
      if (this.room === room) await this.disconnect();
      throw error &&
        typeof error === "object" &&
        "code" in error &&
        typeof error.code === "string"
        ? error
        : rtcMediaFailure(error);
    }
  }
  async disconnect() {
    this.audioPolicy.clear();
    this.connectionGeneration++;
    if (this.disconnecting) return this.disconnecting;
    this.disconnecting = this.disconnectMedia().finally(() => {
      this.disconnecting = undefined;
    });
    return this.disconnecting;
  }
  private async disconnectMedia() {
    this.audioParticipants = [];
    const focus = this.focus;
    this.focus = undefined;
    const room = this.room;
    this.room = null;
    const localTracks = [
      ...(room?.localParticipant.trackPublications?.values() ?? []),
    ].flatMap((publication) => (publication.track ? [publication.track] : []));
    const audio = this.audio;
    this.audio = null;
    audio?.clear();
    try {
      if (room) {
        room.removeAllListeners();
        await room.disconnect(true);
      }
    } catch (error) {
      // A rejected SDK shutdown must not leave local capture running.
      localTracks.forEach((track) => track.stop());
      throw error;
    } finally {
      this.audioBlocked = false;
      focus?.release();
      this.changed();
    }
  }

  async microphone(v: boolean) {
    await this.room?.localParticipant.setMicrophoneEnabled(
      v,
      undefined,
      rtcMicrophonePublishOptions(),
    );
    this.changed();
  }
  async camera(v: boolean) {
    const room = this.room;
    this.cameraQueue = this.cameraQueue
      .catch(() => undefined)
      .then(async () => {
        if (this.room !== room) return;
        await room?.localParticipant.setCameraEnabled(v);
        this.changed();
      });
    await this.cameraQueue;
  }
  async screen(_v: boolean) {
    throw new Error("当前设备暂不支持屏幕共享");
  }
  setVisibleVideos(identities: string[], mainVideo?: string) {
    this.mainVideo = mainVideo;
    this.visibleVideos = [...new Set(identities.filter(Boolean))].slice(0, 9);
    this.updateSubscriptions();
  }
  private updateAudioSubscriptions() {
    const room = this.room;
    if (!this.subscriptionsReady || !room ||
        room.localParticipant?.permissions?.canSubscribe === false) {
      this.audioPolicy.clear();
      return;
    }
    applyRTCAudioSubscriptions(
      this.audioParticipants,
      this.audioPolicy.select(this.audioParticipants, room.activeSpeakers ?? []),
    );
  }
  private updateSubscriptions() {
    const participants = this.room
      ? [...this.room.remoteParticipants.values()]
      : [];

    if (
      !this.subscriptionsReady ||
      !this.room ||
      this.room.localParticipant?.permissions?.canSubscribe === false
    ) {
      this.audioPolicy.clear();
      return;
    }
    this.audioParticipants = participants;
    applyRTCSubscriptions(
      participants,
      this.visibleVideos,
      9,
      this.audioPolicy.select(participants, this.room.activeSpeakers ?? []),
      this.mainVideo,
    );
  }
  async speaker(_v: boolean) {}
  needsAudioGesture() {
    return this.audioBlocked;
  }
  async resumeAudio() {
    const room = this.room;
    if (!room) return;
    try {
      await room.startAudio();
      if (this.room !== room) return;
      this.audioBlocked = !room.canPlaybackAudio;
      this.changed();
    } catch (error) {
      if (this.room === room) {
        this.audioBlocked = true;
        this.changed();
      }
      throw error;
    }
  }
}

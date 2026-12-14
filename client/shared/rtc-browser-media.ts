import { RTCScreenAudio } from "./rtc-screen-audio";
import { RTCAudioPlayback } from "./rtc-audio-playback";
import {
  applyRTCSubscriptions,
  rtcCameraPublishOptions,
  rtcMicrophonePublishOptions,
  applyRTCAudioSubscriptions,
  RTCAudioSubscriptions,
} from "./rtc-subscriptions";
import {
  rtcMediaFailure,
  rtcSDKConnectOptions,
  rtcSDKReconnectPolicy,
  type RTCMediaEvent,
} from "./rtc-media-recovery";
import {
  Room,
  RoomEvent,
  supportsVP9,
  Track,
  type LocalVideoTrack,
  type RemoteTrack,
  type RemoteParticipant,
} from "livekit-client";
import type { RTCJoinResult, RTCMediaPort } from "./rtc";

export const RTC_VIDEO_QUALITIES = {
  "360p": { width: 640, height: 360, frameRate: 15 },
  "720p": { width: 1280, height: 720, frameRate: 15 },
} as const;
export type RTCVideoQuality = keyof typeof RTC_VIDEO_QUALITIES;

function cameraPublishOptions(quality: RTCVideoQuality) {
  const chromium = globalThis.navigator?.userAgent.match(
    /(?:Chrome|Chromium)\/(\d+)/,
  );
  const vp9 =
    typeof supportsVP9 === "function" &&
    supportsVP9() &&
    !!chromium &&
    Number(chromium[1]) >= 113;
  return {
    source: Track.Source.Camera,
    ...rtcCameraPublishOptions(quality, vp9),
  };
}

export class BrowserRTCMedia implements RTCMediaPort {
  videoQuality: RTCVideoQuality = "360p";
  private changingVideoQuality = false;
  private qualityChange: Promise<void> | undefined;
  private cameraQuality: RTCVideoQuality | null = null;
  videoQualityError = "";
  private disconnecting: Promise<void> | undefined;
  private connectionGeneration = 0;
  private visibleVideos: string[] = [];
  private mainVideo: string | undefined;
  private subscriptionsReady = false;
  private audioPolicy = new RTCAudioSubscriptions(() => this.updateAudioSubscriptions());
  private audioParticipants: RemoteParticipant[] = [];
  room: Room | null = null;
  private root: HTMLElement | null = null;
  private audioPlayback: RTCAudioPlayback | null = null;
  private listeners = new Set<() => void>();
  private revision = 0;
  private audible = false;
  private screenPolicy = new RTCScreenAudio();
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
    this.listeners.forEach((l) => l());
  };
  async requestPermissions(video: boolean) {
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error("当前环境不支持通话，请使用 HTTPS 和受支持的浏览器");
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video,
    });
    stream.getTracks().forEach((t) => t.stop());
  }
  async connect(
    result: RTCJoinResult,
    onDisconnect: () => void,
    onStateChange?: (event: RTCMediaEvent) => void,
    onScreenShareChange?: (enabled: boolean) => void,
  ) {
    const closing = this.disconnect();
    const generation = this.connectionGeneration;
    await closing;
    if (generation !== this.connectionGeneration)
      throw rtcMediaFailure({ reasonName: "Cancelled" });
    let established = false;
    const room = new Room({
      publishDefaults: { videoCodec: "h264", backupCodec: false },
      reconnectPolicy: rtcSDKReconnectPolicy,
      // The layout owns subscriptions and exact main/thumbnail quality.
      // Element-size adaptation would downshift a letterboxed HD main tile.
      adaptiveStream: false,
      dynacast: true,
      stopLocalTrackOnUnpublish: true,
      videoCaptureDefaults: {
        resolution: RTC_VIDEO_QUALITIES[this.videoQuality],
      },
    });
    this.screenPolicy = new RTCScreenAudio();
    this.audioPolicy = new RTCAudioSubscriptions(() => this.updateAudioSubscriptions());
    this.audioParticipants = [];
    this.subscriptionsReady = false;
    this.room = room;
    this.cameraQuality = null;

    this.root = document.createElement("div");
    this.root.dataset.rtcAudio = "true";
    document.body.append(this.root);
    const playback = new RTCAudioPlayback(this.root, () => {
      if (this.room !== room) return;
      this.audible = true;
      this.notifyChanged();
    });
    this.audioPlayback = playback;
    room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
      if (this.room !== room) return;
      if (track.kind === Track.Kind.Video) {
        // Keep a small receiver buffer for paced multi-party video. This does
        // not change the codec, frame rate or resolution of the media.
        track.setPlayoutDelay(0.1);
      }
      if (track.kind === Track.Kind.Audio) {
        playback.attach(track);
        // Audio playback has no tile to render. Speaker and publication
        // metadata already drive the roster; successful attachment need not
        // rescan video subscriptions or redraw the meeting.
        return;
      }
      this.changed();
    });
    room.on(RoomEvent.TrackUnsubscribed, (track) => {
      if (track.kind === Track.Kind.Audio) playback.detach(track);
      else track.detach().forEach((el) => el.remove());
      if (track.kind !== Track.Kind.Audio) this.changed();
    });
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
      RoomEvent.Reconnecting,
      RoomEvent.Reconnected,
      RoomEvent.LocalTrackSubscribed,
    ])
      room.on(event, this.changed);
    // Audio responds to SFU speaker metadata without rescanning video layout.
    let notifiedSpeakers: string[] = [];
    room.on(RoomEvent.ActiveSpeakersChanged, () => {
      if (this.room === room) {
        const speakers = room.activeSpeakers ?? [];
        const identities = speakers.map((speaker) => speaker.identity);
        // Level-only updates do not change the speaking indicator, speaker
        // layout or desired subscriptions. Avoid waking the whole meeting UI.
        if (
          identities.length === notifiedSpeakers.length &&
          identities.every(
            (identity, index) => identity === notifiedSpeakers[index],
          )
        )
          return;
        notifiedSpeakers = identities;
        this.updateAudioSubscriptions();
        this.notifyChanged();
      }
    });
    for (const event of [
      RoomEvent.LocalTrackPublished,
      RoomEvent.LocalTrackUnpublished,
      RoomEvent.TrackMuted,
      RoomEvent.TrackUnmuted,
    ]) {
      room.on(event, () => {
        if (this.room === room && established)
          onScreenShareChange?.(this.isScreenSharing());
      });
    }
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
      await room.connect(
        result.livekit_url,
        result.token!,
        rtcSDKConnectOptions(result),
      );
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
    const root = this.root;
    this.root = null;
    this.audioPlayback?.clear();
    this.audioPlayback = null;
    const room = this.room;
    this.room = null;
    const localTracks = [
      ...(room?.localParticipant.trackPublications?.values() ?? []),
    ].flatMap((publication) => (publication.track ? [publication.track] : []));
    this.audioParticipants = [];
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
      root?.remove();
      this.audible = false;
      this.changed();
    }
  }

  async microphone(enabled: boolean) {
    if (!this.room) return;
    await this.room.localParticipant.setMicrophoneEnabled(
      enabled,
      undefined,
      rtcMicrophonePublishOptions(),
    );
    this.changed();
  }
  async camera(enabled: boolean) {
    const room = this.room;
    await this.qualityChange;
    if (this.room !== room) return;
    if (!room) return;
    const existing = room.localParticipant.getTrackPublication(
      Track.Source.Camera,
    )?.videoTrack;
    await room.localParticipant.setCameraEnabled(
      enabled,
      { resolution: RTC_VIDEO_QUALITIES[this.videoQuality] },
      cameraPublishOptions(this.videoQuality),
    );
    if (this.room !== room) {
      existing?.stop();
      return;
    }
    // LiveKit reuses muted publications and ignores capture options on unmute.
    if (enabled && existing && this.cameraQuality !== this.videoQuality)
      await this.replaceCameraPublication(room, existing, this.videoQuality);
    if (this.room !== room) {
      existing?.stop();
      return;
    }
    if (enabled) this.cameraQuality = this.videoQuality;
    this.changed();
  }
  isChangingVideoQuality() {
    return this.changingVideoQuality;
  }
  private async replaceCameraPublication(
    room: Room,
    track: LocalVideoTrack,
    quality: RTCVideoQuality,
  ) {
    const previous = this.cameraQuality ?? this.videoQuality;
    // A restart can change capture dimensions, but RTCRtpSender cannot grow
    // from the two 360p encodings to the three HD encodings. Re-publish only
    // the camera so the SDK negotiates the correct layers and bitrate budget.
    try {
      await room.localParticipant.unpublishTrack(track, false);
      if (this.room !== room) return;
      await track.restartTrack({ resolution: RTC_VIDEO_QUALITIES[quality] });
      if (this.room !== room) return;
      await room.localParticipant.publishTrack(
        track,
        cameraPublishOptions(quality),
      );
    } catch (error) {
      if (this.room === room) {
        try {
          await track.restartTrack({
            resolution: RTC_VIDEO_QUALITIES[previous],
          });
          if (this.room === room)
            await room.localParticipant.publishTrack(
              track,
              cameraPublishOptions(previous),
            );
        } catch {
          // Keep a failed rollback from retaining a capture with no publication.
          track.stop();
        }
      }
      throw error;
    } finally {
      if (this.room !== room) track.stop();
    }
  }
  setVideoQuality(quality: RTCVideoQuality) {
    if (
      !(quality in RTC_VIDEO_QUALITIES) ||
      this.changingVideoQuality ||
      quality === this.videoQuality
    )
      return Promise.resolve();
    const pending = this.changeVideoQuality(quality);
    this.qualityChange = pending;
    return pending.finally(() => {
      if (this.qualityChange === pending) this.qualityChange = undefined;
    });
  }
  private async changeVideoQuality(quality: RTCVideoQuality) {
    this.changingVideoQuality = true;
    this.videoQualityError = "";
    this.changed();
    const room = this.room;
    const track = room?.localParticipant.getTrackPublication(
      Track.Source.Camera,
    )?.videoTrack;
    try {
      // Changing the preference with the camera off must never start capture.
      if (track && !track.isMuted)
        await this.replaceCameraPublication(room!, track, quality);
      if (this.room === room) {
        this.videoQuality = quality;
        if (track && !track.isMuted) this.cameraQuality = quality;
      }
    } catch {
      if (this.room === room)
        this.videoQualityError = "无法切换摄像头清晰度，请重试";
    } finally {
      this.changingVideoQuality = false;
      this.changed();
    }
  }
  private screenPort() {
    const room = this.room;
    if (!room) return null;
    const local = room.localParticipant;
    return {
      stopAudio: () =>
        local.getTrackPublication(Track.Source.ScreenShareAudio)?.track?.stop(),
      removeAudio: async () => {
        const track = local.getTrackPublication(
          Track.Source.ScreenShareAudio,
        )?.track;
        if (track) await local.unpublishTrack(track, true);
      },
      screen: (enabled: boolean, audio: boolean) =>
        local.setScreenShareEnabled(enabled, { audio }),
    };
  }
  async screenAudioAllowed(allowed: boolean) {
    const port = this.screenPort();
    if (port) await this.screenPolicy.setAllowed(port, allowed);
  }
  isScreenSharing() {
    return this.room?.localParticipant?.isScreenShareEnabled ?? false;
  }
  async screen(enabled: boolean, audio = false) {
    const port = this.screenPort();
    if (!port) return;
    await this.screenPolicy.screen(port, enabled, audio);
    this.changed();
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
      this.audioParticipants,
      this.visibleVideos,
      9,
      this.audioPolicy.select(
        this.audioParticipants,
        this.room.activeSpeakers ?? [],
      ),
      this.mainVideo,
    );
  }
  needsAudioGesture() {
    return this.audible;
  }
  async resumeAudio() {
    await this.room?.startAudio();
    this.audible = false;
    this.changed();
  }
}

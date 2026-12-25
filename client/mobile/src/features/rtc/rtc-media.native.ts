import type { RemoteParticipant } from "livekit-client";
import {
  applyRTCSubscriptions,
  type RTCVideoTarget,
  applyRTCAudioSubscriptions,
  rtcCameraPublishOptions,
  rtcMicrophonePublishOptions,
  RTCAudioSubscriptions,
} from "@/domain/rtc/rtc-subscriptions";
import {
  rtcMediaFailure,
  rtcSDKConnectOptions,
  rtcSDKReconnectPolicy,
  type RTCMediaEvent,
} from "@/domain/rtc/rtc-media-recovery";
import { audioFocus, type AudioFocusLease } from "@/domain/audio/audio-focus";
import { requireOptionalNativeModule } from "expo-modules-core";
import {
  AudioSession,
  AndroidAudioTypePresets,
  registerGlobals,
} from "@livekit/react-native";
import { mediaDevices } from "@livekit/react-native-webrtc";
import * as Crypto from "expo-crypto";
import { Room, RoomEvent, Track } from "livekit-client";
import { AppRegistry, Platform } from "react-native";
import type { RTCJoinResult, RTCMediaPort } from "@/domain/rtc/rtc";

if (!globalThis.crypto?.getRandomValues)
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: {
      ...globalThis.crypto,
      getRandomValues: Crypto.getRandomValues,
      randomUUID: Crypto.randomUUID,
    },
  });
registerGlobals();

// Register once across Fast Refresh. The native foreground call service owns
// this task's lifetime and finishes it when the call service stops.
const backgroundRuntime = globalThis as typeof globalThis & { __magicChatCallTaskRegistered?: boolean };
if (Platform.OS === "android" && !backgroundRuntime.__magicChatCallTaskRegistered) {
  AppRegistry.registerHeadlessTask("MagicChatOngoingCall", () => () => new Promise<void>(() => {}));
  backgroundRuntime.__magicChatCallTaskRegistered = true;
}

export class MobileRTCMedia implements RTCMediaPort {
  supportsScreenShare = () => Platform.OS === "android";
  private onScreenShareChange?: (enabled: boolean) => void;
  private focus: AudioFocusLease | undefined;
  private disconnecting: Promise<void> | undefined;
  private cameraQueue = Promise.resolve();
  private microphoneIntent = 0;
  private connectionGeneration = 0;
  private routeGeneration = 0;
  private visibleVideos: (string | RTCVideoTarget)[] = [];
  private mainVideo: string | undefined;
  private subscriptionsReady = false;
  private audioParticipants: RemoteParticipant[] = [];
  private audioPolicy = new RTCAudioSubscriptions(() =>
    this.updateAudioSubscriptions(),
  );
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
  needsAudioGesture = () => false;
  async resumeAudio() {}
  private changed = () => {
    this.updateSubscriptions();
    this.notifyChanged();
  };
  private notifyChanged = () => {
    this.revision++;
    this.listeners.forEach((fn) => fn());
  };
  async requestPermissions(video: boolean) {
    if (Platform.OS === "android") {
      const system = requireOptionalNativeModule<{
        requestDesktopAudioDockPermissionAsync?: () => Promise<boolean>;
      }>("MagicChatRTCSystem");
      await system?.requestDesktopAudioDockPermissionAsync?.();
    }
    const focus = await audioFocus.acquire("call", async () => {});
    try {
      await focus.run(async () => {
        const stream = await mediaDevices.getUserMedia({ audio: true, video });
        stream.getTracks().forEach((t) => t.stop());
      });
    } finally {
      focus.release();
    }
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
    try {
      await focus.run(async () => {
        await AudioSession.configureAudio({
          android: { audioTypeOptions: AndroidAudioTypePresets.communication },
          ios: { defaultOutput: "earpiece" },
        });
        await AudioSession.startAudioSession();
      });
      if (!focus.current() || generation !== this.connectionGeneration)
        throw rtcMediaFailure({ reasonName: "Cancelled" });
      const room = new Room({
        publishDefaults: rtcCameraPublishOptions(),
        reconnectPolicy: rtcSDKReconnectPolicy,
        adaptiveStream: true,
        dynacast: true,
        videoCaptureDefaults: {
          resolution: { width: 640, height: 360, frameRate: 15 },
        },
      });
      this.subscriptionsReady = false;
      this.audioPolicy = new RTCAudioSubscriptions(() =>
        this.updateAudioSubscriptions(),
      );
      this.room = room;
      this.onScreenShareChange = onScreenShareChange;
      for (const event of [
        RoomEvent.LocalTrackPublished,
        RoomEvent.LocalTrackUnpublished,
      ]) {
        room.on(event, () => {
          if (this.room === room)
            this.onScreenShareChange?.(this.isScreenSharing());
        });
      }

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
        RoomEvent.Reconnecting,
        RoomEvent.Reconnected,
      ])
        room.on(event, this.changed);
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
      if (generation === this.connectionGeneration) await this.disconnect();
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
    this.onScreenShareChange = undefined;
    const localTracks = [
      ...(room?.localParticipant.trackPublications?.values() ?? []),
    ].flatMap((publication) => (publication.track ? [publication.track] : []));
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
      try {
        if (focus) await AudioSession.stopAudioSession();
      } finally {
        focus?.release();
        this.changed();
      }
    }
  }

  async microphone(enabled: boolean) {
    const room = this.room;
    const focus = this.focus;
    const intent = ++this.microphoneIntent;
    if (!room || !focus?.current()) return;
    // Muting releases capture and does not configure audio focus. Do not queue
    // it behind an unrelated camera publication or an unanswered native picker.
    if (!enabled) {
      await room.localParticipant.setMicrophoneEnabled(false);
      this.changed();
      return;
    }
    await focus.run(async () => {
      if (this.room !== room || intent !== this.microphoneIntent) return;
      await room?.localParticipant.setMicrophoneEnabled(
        enabled,
        undefined,
        rtcMicrophonePublishOptions(),
      );
      if (this.room !== room || intent !== this.microphoneIntent)
        await room.localParticipant.setMicrophoneEnabled(false);
    });
    this.changed();
  }
  async camera(enabled: boolean) {
    const room = this.room;
    this.cameraQueue = this.cameraQueue
      .catch(() => undefined)
      .then(async () => {
        if (this.room !== room) return;
        await this.focus?.run(async () => {
          await room?.localParticipant.setCameraEnabled(enabled);
        });
        this.changed();
      });
    await this.cameraQueue;
  }
  isScreenSharing() {
    return this.room?.localParticipant.isScreenShareEnabled ?? false;
  }
  async screenAudioAllowed(allowed: boolean) {
    if (allowed) return;
    const local = this.room?.localParticipant;
    const track = local?.getTrackPublication(
      Track.Source.ScreenShareAudio,
    )?.track;
    track?.stop();
    if (track) await local!.unpublishTrack(track, true);
  }
  async screen(enabled: boolean) {
    if (!this.supportsScreenShare())
      throw new Error("当前客户端暂不支持发起屏幕共享");
    const room = this.room;
    const generation = this.connectionGeneration;
    if (!room) return;
    try {
      // Android offers app-window selection on supported system versions.
      // Keep shared audio separate from the meeting microphone.
      await room.localParticipant.setScreenShareEnabled(enabled, {
        audio: false,
      });
    } catch (error) {
      if (
        enabled &&
        error &&
        typeof error === "object" &&
        "name" in error &&
        (error.name === "NotAllowedError" ||
          ((error.name === "Error" || error.name === "DOMException") &&
            "message" in error &&
            error.message === "NotAllowedError"))
      ) {
        // LiveKit's Android WebRTC wrapper keeps the message but drops the native code.
        if (this.room === room) this.onScreenShareChange?.(false);
        return;
      }
      throw error;
    }
    if (generation !== this.connectionGeneration || this.room !== room) {
      if (enabled) await room.localParticipant.setScreenShareEnabled(false);
      return;
    }
    this.onScreenShareChange?.(this.isScreenSharing());
    this.changed();
  }
  setVisibleVideos(
    identities: (string | RTCVideoTarget)[],
    mainVideo?: string,
  ) {
    this.mainVideo = mainVideo;
    this.visibleVideos = identities.map((target) =>
      typeof target === "string" ? target : { ...target },
    );
    this.updateSubscriptions();
  }
  private updateAudioSubscriptions() {
    const room = this.room;
    if (
      !this.subscriptionsReady ||
      !room ||
      room.localParticipant?.permissions?.canSubscribe === false
    ) {
      this.audioPolicy.clear();
      return;
    }
    applyRTCAudioSubscriptions(
      this.audioParticipants,
      this.audioPolicy.select(
        this.audioParticipants,
        room.activeSpeakers ?? [],
      ),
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
  async speaker(enabled: boolean) {
    const room = this.room;
    if (!room) return;
    const generation = this.connectionGeneration;
    const route = ++this.routeGeneration;
    if (Platform.OS === "android") {
      const system = requireOptionalNativeModule<{
        setSpeakerAsync?(enabled: boolean): Promise<boolean>;
      }>("MagicChatRTCSystem");
      const selected = await system
        ?.setSpeakerAsync?.(enabled)
        .catch(() => false);
      if (
        this.room !== room ||
        this.connectionGeneration !== generation ||
        this.routeGeneration !== route
      )
        return;
      if (selected) return;
    }

    await AudioSession.selectAudioOutput(
      Platform.OS === "ios"
        ? enabled
          ? "force_speaker"
          : "default"
        : enabled
          ? "speaker"
          : "earpiece",
    );
  }
}

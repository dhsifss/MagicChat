import { BrowserRTCMedia } from "@chaitin/magicmeet/rtc-browser-media"
import { Room, RoomEvent, Track } from "livekit-client"

// Test-only observations over real device and peer APIs. Never imported by the
// application; do not expose device labels, SDP, credentials or audio samples.
export function observeRTCMedia() {
  const tracks: MediaStreamTrack[] = []
  const captureEvents: {utc: string; kind: string; event: string}[] = []
  const peers: RTCPeerConnection[] = []
  const rooms: Room[] = []
  const observedAdapters = new WeakSet<BrowserRTCMedia>()
  const mediaDiagnostics = { speakerEvents: 0, snapshotNotifications: 0 }
  const audioEvents: {utc: string; event: string; identity?: string; speakers?: string[]; subscribedSpeakers?: string[]}[] = []
  const originalConnect = BrowserRTCMedia.prototype.connect
  BrowserRTCMedia.prototype.connect = async function (...args) {
    if (!observedAdapters.has(this)) {
      observedAdapters.add(this)
      this.subscribe(() => mediaDiagnostics.snapshotNotifications++)
    }
    await originalConnect.apply(this, args)
    const room = this.room!
    rooms.push(room)
    const subscribedSpeakers = () => room.activeSpeakers.filter(p =>
      [...(room.remoteParticipants.get(p.identity)?.audioTrackPublications.values() ?? [])].some(pub =>
        pub.source === Track.Source.Microphone && pub.isDesired && pub.isSubscribed
      )).map(p => p.identity)
    room.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
      mediaDiagnostics.speakerEvents++
      audioEvents.push({ utc: new Date().toISOString(), event: "speakers", speakers: speakers.filter(p => !p.isLocal).map(p => p.identity), subscribedSpeakers: subscribedSpeakers() })
    })
    room.on(RoomEvent.TrackSubscribed, (track, _publication, peer) => {
      if (track.kind === Track.Kind.Audio)
        audioEvents.push({utc: new Date().toISOString(), event: "audio-subscribed", identity: peer.identity, subscribedSpeakers: subscribedSpeakers()})
    })
    room.on(RoomEvent.TrackUnsubscribed, (track, _publication, peer) => {
      if (track.kind === Track.Kind.Audio)
        audioEvents.push({utc: new Date().toISOString(), event: "audio-unsubscribed", identity: peer.identity})
    })
  }
  const originalCapture = navigator.mediaDevices.getUserMedia.bind(
    navigator.mediaDevices
  )
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    const stream = await originalCapture(constraints)
    tracks.push(...stream.getTracks())
    for (const track of stream.getTracks())
      for (const event of ["mute", "unmute", "ended"])
        track.addEventListener(event, () => {
          if (captureEvents.length < 2000)
            captureEvents.push({utc: new Date().toISOString(), kind: track.kind, event})
        })
    return stream
  }
  const OriginalPeer = window.RTCPeerConnection
  window.RTCPeerConnection = class extends OriginalPeer {
    constructor(...args: ConstructorParameters<typeof RTCPeerConnection>) {
      super(...args)
      peers.push(this)
    }
  }
  Object.assign(window, {
    rtcTestCaptureEvents: () => [...captureEvents],
    rtcTestStats: async () => {
      const reports: Record<string, unknown>[] = []
      for (const [peerIndex, peer] of peers.entries()) {
        if (peer.connectionState === "closed") continue
        const stats = await peer.getStats()
        stats.forEach((item) => {
          if (
            ![
              "inbound-rtp",
              "outbound-rtp",
              "remote-inbound-rtp",
              "media-source",
              "codec",
              "transport",
              "candidate-pair",
              "local-candidate",
              "remote-candidate",
            ].includes(item.type)
          )
            return
          const entry: Record<string, unknown> = { peerIndex }
          // Explicit allowlist: never record candidate addresses, SDP or tokens.
          for (const field of [
            "id",
            "type",
            "timestamp",
            "kind",
            "ssrc",
            "trackIdentifier",
            "audioLevel",
            "totalAudioEnergy",
            "silentConcealedSamples",
            "insertedSamplesForDeceleration",
            "removedSamplesForAcceleration",
            "totalSamplesDuration",
            "concealmentEvents",
            "jitterBufferDelay",
            "jitterBufferTargetDelay",
            "jitterBufferMinimumDelay",
            "jitterBufferEmittedCount",
            "rid",
            "codecId",
            "mimeType",
            "clockRate",
            "payloadType",
            "channels",
            "sdpFmtpLine",
            "scalabilityMode",
            "active",
            "encoderImplementation",
            "decoderImplementation",
            "powerEfficientEncoder",
            "powerEfficientDecoder",
            "framesEncoded",
            "framesSent",
            "framesReceived",
            "framesDecoded",
            "framesDropped",
            "totalProcessingDelay",
            "totalInterFrameDelay",
            "totalSquaredInterFrameDelay",
            "totalAssemblyTime",
            "framesAssembledFromMultiplePackets",
            "estimatedPlayoutTimestamp",
            "pauseCount",
            "totalPausesDuration",
            "framesPerSecond",
            "frameWidth",
            "frameHeight",
            "frames",
            "width",
            "height",
            "totalEncodeTime",
            "totalDecodeTime",
            "totalPacketSendDelay",
            "headerBytesReceived",
            "headerBytesSent",
            "retransmittedPacketsReceived",
            "retransmittedBytesReceived",
            "fecPacketsReceived",
            "fecPacketsDiscarded",
            "packetsDiscarded",
            "keyFramesDecoded",
            "keyFramesEncoded",
            "qpSum",
            "targetBitrate",
            "totalEncodedBytesTarget",
            "qualityLimitationDurations",
            "qualityLimitationResolutionChanges",
            "bytesSent",
            "bytesReceived",
            "packetsSent",
            "packetsReceived",
            "packetsLost",
            "jitter",
            "roundTripTime",
            "currentRoundTripTime",
            "nackCount",
            "pliCount",
            "firCount",
            "freezeCount",
            "totalFreezesDuration",
            "retransmittedBytesSent",
            "retransmittedPacketsSent",
            "concealedSamples",
            "totalSamplesReceived",
            "qualityLimitationReason",
            "availableOutgoingBitrate",
            "selectedCandidatePairId",
            "localCandidateId",
            "remoteCandidateId",
            "candidateType",
            "protocol",
            "relayProtocol",
            "tcpType",
            "state",
            "nominated",
          ]) {
            if (item[field] !== undefined) entry[field] = item[field]
          }
          reports.push(entry)
        })
      }
      const page: Record<string, number> = {}
      const memory = (performance as Performance & {
        memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number }
      }).memory
      if (memory) {
        for (const field of ["usedJSHeapSize", "totalJSHeapSize", "jsHeapSizeLimit"] as const)
          if (typeof memory[field] === "number") page[field] = memory[field]
      }
      return {
        utc: new Date().toISOString(),
        monotonicMs: performance.now(),
        ...(Object.keys(page).length ? { page } : {}),
        mediaDiagnostics: {
          ...mediaDiagnostics,
          audioElements: document.querySelectorAll('[data-rtc-audio] audio').length,
        },
        reports,
        videoSubscriptions: rooms.filter(room => room.state === "connected").flatMap(room =>
          [...room.remoteParticipants.values()].flatMap(peer =>
            [...peer.videoTrackPublications.values()].map(pub => ({
              identity: peer.identity, source: pub.source, desired: pub.isDesired,
              subscribed: pub.isSubscribed, quality: pub.videoQuality,
              trackIdentifier: pub.videoTrack?.mediaStreamTrack.id,
            }))
          )
        ),
        audioSubscriptions: rooms.filter(room => room.state === "connected").flatMap(room =>
          [...room.remoteParticipants.values()].flatMap(peer =>
            [...peer.audioTrackPublications.values()].map(pub => ({
              identity: peer.identity, source: pub.source, muted: pub.isMuted,
              desired: pub.isDesired, subscribed: pub.isSubscribed,
              speaking: room.activeSpeakers.some(speaker => speaker.identity === peer.identity),
              trackIdentifier: pub.audioTrack?.mediaStreamTrack.id,
            }))
          )
        ),
        tracks: tracks
          .filter((track) => track.readyState === "live")
          .map((track) => {
            const settings = track.getSettings()
            return {
              kind: track.kind,
              enabled: track.enabled,
              readyState: track.readyState,
              muted: track.muted,
              width: settings.width,
              height: settings.height,
              frameRate: settings.frameRate,
              ...Object.fromEntries(
                ["channelCount", "sampleRate", "sampleSize", "echoCancellation",
                  "noiseSuppression", "autoGainControl", "latency"]
                  .filter(key => (settings as unknown as Record<string, unknown>)[key] !== undefined)
                  .map(key => [key, (settings as unknown as Record<string, unknown>)[key]])
              ),
              ...(track.contentHint ? { contentHint: track.contentHint } : {}),
            }
          }),
      }
    },
    rtcTestAudioEvents: () => audioEvents,
    rtcTestMedia: async () => {
      let receivedPackets = 0
      let sentPackets = 0
      for (const peer of peers) {
        if (peer.connectionState === "closed") continue
        const stats = await peer.getStats()
        stats.forEach((item) => {
          if (item.kind !== "audio") return
          if (item.type === "inbound-rtp")
            receivedPackets += item.packetsReceived ?? 0
          if (item.type === "outbound-rtp") sentPackets += item.packetsSent ?? 0
        })
      }
      return {
        tracks: tracks.map((track) => ({
          kind: track.kind,
          enabled: track.enabled,
          readyState: track.readyState,
        })),
        peers: peers.map((peer) => peer.connectionState),
        receivedPackets,
        sentPackets,
      }
    },
  })
}

// Test-only observations over real device and peer APIs. Never imported by the
// application; do not expose device labels, SDP, credentials or audio samples.
export function observeRTCMedia() {
  const tracks: MediaStreamTrack[] = []
  const peers: RTCPeerConnection[] = []
  const originalCapture = navigator.mediaDevices.getUserMedia.bind(
    navigator.mediaDevices
  )
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    const stream = await originalCapture(constraints)
    tracks.push(...stream.getTracks())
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

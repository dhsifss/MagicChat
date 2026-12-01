type VideoPublication = {
  source: string
  isMuted: boolean
  isDesired: boolean
  setSubscribed(subscribed: boolean): void
}
type RemoteParticipant = {
  identity: string
  videoTrackPublications: Map<string, VideoPublication>
  audioTrackPublications: Map<
    string,
    { isDesired: boolean; setSubscribed(subscribed: boolean): void }
  >
}

/** Publication metadata exists before subscription. Never use .track to choose
 * the desired source: hidden shares would otherwise never become visible. */
export function rtcVideoSource(
  publications: Iterable<{ source: string; isMuted: boolean }>,
): string | null {
  const active = [...publications].filter((publication) => !publication.isMuted)
  if (active.some((publication) => publication.source === "screen_share"))
    return "screen_share"
  return active.some((publication) => publication.source === "camera")
    ? "camera"
    : null
}

export function applyRTCSubscriptions(
  participants: Iterable<RemoteParticipant>,
  visible: readonly string[],
  limit: number,
) {
  const identities = new Set(visible.slice(0, limit))
  for (const participant of participants) {
    // Audio remains subscribed independently of video pagination.
    for (const publication of participant.audioTrackPublications.values())
      if (!publication.isDesired) publication.setSubscribed(true)
    const source = identities.has(participant.identity)
      ? rtcVideoSource(participant.videoTrackPublications.values())
      : null
    let selected = false
    for (const publication of participant.videoTrackPublications.values()) {
      const subscribe =
        !selected &&
        source !== null &&
        publication.source === source &&
        !publication.isMuted
      if (subscribe) selected = true
      if (publication.isDesired !== subscribe)
        publication.setSubscribed(subscribe)
    }
  }
}

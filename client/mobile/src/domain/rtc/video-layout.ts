import { rtcVideoSource } from "../../../../shared/rtc-subscriptions";

type VideoParticipant = {
  identity: string;
  isSpeaking: boolean;
  videoTrackPublications: ReadonlyMap<
    string,
    { source: string; isMuted: boolean }
  >;
};

/** Select from publication metadata, including tracks not yet subscribed. */
export function rtcMobileVideoLayout<T extends VideoParticipant>(
  participants: readonly T[],
  speakerView: boolean,
  page: number,
  activeSpeaker?: string,
) {
  const ordered = [...participants].sort(
    (a, b) =>
      Number(
        rtcVideoSource(b.videoTrackPublications.values()) === "screen_share",
      ) -
        Number(
          rtcVideoSource(a.videoTrackPublications.values()) === "screen_share",
        ) ||
      (speakerView
        ? Number(b.identity === activeSpeaker) -
            Number(a.identity === activeSpeaker) ||
          Number(b.isSpeaking) - Number(a.isSpeaking)
        : 0),
  );
  const pages = speakerView ? 1 : Math.max(1, Math.ceil(ordered.length / 9));
  const current = Math.max(0, Math.min(page, pages - 1));
  return {
    page: current,
    pages,
    visible: speakerView
      ? ordered.slice(0, 1)
      : ordered.slice(current * 9, (current + 1) * 9),
  };
}

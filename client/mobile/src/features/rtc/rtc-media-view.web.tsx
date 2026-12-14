import type { RTCSession } from "../../../../shared/rtc";
import { useEffect, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { Track, type VideoTrack } from "livekit-client";
import { MobileRTCMedia } from "./rtc-media.web";
import { rtcMainVideo, rtcVideoSource } from "../../../../shared/rtc-subscriptions";
import { XGUIButton } from "@/xgui";
import { rtcMobileVideoLayout } from "@/domain/rtc/video-layout";
export function RTCMediaView({
  media,
}: {
  media: MobileRTCMedia;
  session?: RTCSession;
}) {
  useSyncExternalStore(media.subscribe, media.getSnapshot);
  const participants = media.room
    ? [media.room.localParticipant, ...media.room.remoteParticipants.values()]
    : [];
  const [page, setPage] = useState(0);
  const [speakerView, setSpeakerView] = useState(false);
  const {
    visible,
    pages,
    page: current,
  } = rtcMobileVideoLayout(
    participants,
    speakerView,
    page,
    media.room?.activeSpeakers[0]?.identity,
  );
  const mainVideo = rtcMainVideo(visible, media.room?.localParticipant.identity);
  const identities = visible.map((p) => p.identity).join(",");
  useEffect(() => {
    media.setVisibleVideos(identities.split(","), mainVideo);
  }, [identities, media, mainVideo]);
  useEffect(() => () => media.setVisibleVideos([]), [media]);
  return (
    <View>
      <XGUIButton
        size="mini"
        variant="secondary"
        onPress={() => setSpeakerView(!speakerView)}
      >
        {speakerView ? "宫格视图" : "发言人视图"}
      </XGUIButton>
      <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
        {[...visible]
          .sort(
            (a, b) =>
              Number(b.identity === mainVideo) -
              Number(a.identity === mainVideo),
          )
          .map((p) => (
            <Tile
              key={p.identity}
              speakerView={speakerView || p.identity === mainVideo}
              track={
                p.getTrackPublication(
                  rtcVideoSource(
                    p.videoTrackPublications.values(),
                  ) as Track.Source,
                )?.track as VideoTrack | undefined
              }
            />
          ))}
      </View>
      {pages > 1 && (
        <View style={{ flexDirection: "row", gap: 12 }}>
          <XGUIButton
            size="mini"
            disabled={current === 0}
            onPress={() => setPage(current - 1)}
          >
            上一页
          </XGUIButton>
          <XGUIButton
            size="mini"
            disabled={current + 1 >= pages}
            onPress={() => setPage(current + 1)}
          >
            下一页
          </XGUIButton>
        </View>
      )}
    </View>
  );
}
function Tile({
  track,
  speakerView,
}: {
  track: VideoTrack | undefined;
  speakerView: boolean;
}) {
  const [el, setEl] = useState<HTMLVideoElement | null>(null);
  useEffect(() => {
    if (el && track) {
      track.attach(el);
      return () => {
        track.detach(el);
      };
    }
  }, [track, el]);
  return (
    <video
      ref={setEl}
      autoPlay
      muted
      playsInline
      style={{
        width: speakerView ? "100%" : "31%",
        aspectRatio: speakerView ? "16 / 9" : "1",
        objectFit: "contain",
      }}
    />
  );
}

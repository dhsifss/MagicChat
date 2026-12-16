import {participantID} from "@chaitin/magicmeet/participant"
import { rtcMainVideo, rtcVideoSource } from "@chaitin/magicmeet/rtc-subscriptions";
import type { RTCSession } from "@chaitin/magicmeet";
import { XGUIButton } from "@/xgui";
import { useEffect, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { VideoTrack } from "@livekit/react-native";
import { Track } from "livekit-client";
import { MobileRTCMedia } from "./rtc-media";
import { Text } from "@/components/mi-sans-text";
import { rtcMobileVideoLayout } from "@/domain/rtc/video-layout";
export function RTCMediaView({
  media,
  session,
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
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {[...visible]
          .sort(
            (a, b) =>
              Number(b.identity === mainVideo) -
              Number(a.identity === mainVideo),
          )
          .map((p) => {
            const source = rtcVideoSource(p.videoTrackPublications.values());
            const publication = source
              ? p.getTrackPublication(source as Track.Source)
              : undefined;
            return (
              <View
                key={p.identity}
                style={{
                  width:
                    speakerView || p.identity === mainVideo ? "100%" : "31%",
                  aspectRatio: speakerView ? 16 / 9 : 1,
                  backgroundColor: "#202020",
                  borderRadius: 8,
                  overflow: "hidden",
                }}
              >
                {publication?.track && (
                  <VideoTrack
                    trackRef={{
                      participant: p,
                      publication,
                      source: publication.source,
                    }}
                    style={{ flex: 1 }}
                    objectFit="contain"
                  />
                )}

                <Text style={{ color: "white", padding: 4 }}>
                  {session?.members.find((m) =>
                    session.connections.some(
                      (c) =>
                        c.identity === p.identity && participantID(c)===participantID(m),
                    ),
                  )?.name ||
                    p.name ||
                    "参会成员"}
                </Text>
              </View>
            );
          })}
      </View>
      {pages > 1 && (
        <View style={{ flexDirection: "row", gap: 12, paddingTop: 8 }}>
          <XGUIButton
            size="mini"
            variant="secondary"
            disabled={current === 0}
            onPress={() => setPage(current - 1)}
          >
            上一页
          </XGUIButton>
          <XGUIButton
            size="mini"
            variant="secondary"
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

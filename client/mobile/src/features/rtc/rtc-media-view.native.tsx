import { participantID } from "@/domain/rtc/participant";
import {
  rtcPresentationLayout,
  type RTCVideoTile,
} from "@/domain/rtc/video-layout";
import type { RTCSession } from "@/domain/rtc/rtc";
import { XGUIButton } from "@/xgui";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  Pressable,
  ScrollView,
  View,
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { VideoTrack } from "@livekit/react-native";
import type { Participant } from "livekit-client";
import { MobileRTCMedia } from "./rtc-media";
import { Text } from "@/components/mi-sans-text";

const initialView = {
  page: 0,
  peoplePage: 0,
  speakerView: false,
  peopleHidden: false,
  selectedShare: undefined as string | undefined,
  pinnedCamera: undefined as { shareKey: string; identity: string } | undefined,
};

function NativeVideoTile({
  tile,
  name,
  style,
  onFocus,
}: {
  tile: RTCVideoTile<Participant>;
  name: string;
  style?: StyleProp<ViewStyle>;
  onFocus?: () => void;
}) {
  const publication = [
    ...tile.participant.videoTrackPublications.values(),
  ].find(
    (p) =>
      p.source === tile.source &&
      !p.isMuted &&
      (!tile.trackSid || p.trackSid === tile.trackSid),
  );
  const label = tile.source === "screen_share" ? `${name}的屏幕` : name;
  return (
    <Pressable
      disabled={!onFocus}
      accessibilityRole={onFocus ? "button" : undefined}
      accessibilityLabel={onFocus ? `放大${label}` : label}
      onPress={onFocus}
      style={[
        { backgroundColor: "#202020", borderRadius: 8, overflow: "hidden" },
        style,
      ]}
    >
      {publication?.track ? (
        <VideoTrack
          trackRef={{
            participant: tile.participant,
            publication,
            source: publication.source,
          }}
          style={{ flex: 1 }}
          objectFit="contain"
        />
      ) : (
        <View
          style={{ flex: 1, alignItems: "center", justifyContent: "center" }}
        >
          <Text style={{ color: "white" }}>
            {tile.source === "screen_share"
              ? "正在加载共享画面…"
              : name.slice(0, 2)}
          </Text>
        </View>
      )}
      <Text
        numberOfLines={1}
        style={{
          position: "absolute",
          bottom: 4,
          left: 4,
          right: 4,
          color: "white",
          backgroundColor: "#191919dd",
          padding: 4,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function RTCMediaView({
  media,
  session,
  onSharingChange,
}: {
  media: MobileRTCMedia;
  session?: RTCSession;
  onSharingChange?: (sharing: boolean) => void;
}) {
  useSyncExternalStore(media.subscribe, media.getSnapshot);
  const { width } = useWindowDimensions();
  const wide = width >= 760;
  const participants = media.room
    ? [media.room.localParticipant, ...media.room.remoteParticipants.values()]
    : [];
  const [view, setView] = useState({ sessionID: "", ...initialView });
  const current = view.sessionID === session?.id ? view : initialView;
  const updateView = (changes: Partial<typeof initialView>) =>
    setView((previous) => ({
      ...(previous.sessionID === session?.id ? previous : initialView),
      ...changes,
      sessionID: session?.id ?? "",
    }));
  const layout = rtcPresentationLayout(participants, {
    ...current,
    localIdentity: media.room?.localParticipant.identity,
    activeSpeaker: media.room?.activeSpeakers[0]?.identity,
    peopleLimit: wide ? 4 : 3,
  });
  const shareKey = layout.share?.key;
  useEffect(() => {
    updateView({
      selectedShare: shareKey,
      ...(!shareKey
        ? { pinnedCamera: undefined, peoplePage: 0, peopleHidden: false }
        : {}),
    });
    onSharingChange?.(!!shareKey);
  }, [session?.id, shareKey, onSharingChange]);
  const targets = JSON.stringify(layout.targets);
  const mainCamera = layout.targets.find(
    (target) => target.quality === 2,
  )?.identity;
  useEffect(() => {
    media.setVisibleVideos(JSON.parse(targets));
  }, [targets, media]);
  useEffect(() => () => media.setVisibleVideos([]), [media]);
  const nameFor = (tile: RTCVideoTile<Participant>) =>
    session?.members.find((m) =>
      session.connections.some(
        (c) =>
          c.identity === tile.participant.identity &&
          participantID(c) === participantID(m),
      ),
    )?.name ||
    tile.participant.name ||
    "参会成员";
  const renderTile = (
    tile: RTCVideoTile<Participant>,
    style: StyleProp<ViewStyle>,
    onFocus?: () => void,
  ) => (
    <NativeVideoTile
      key={tile.key}
      tile={tile}
      name={nameFor(tile)}
      style={style}
      onFocus={onFocus}
    />
  );
  return (
    <View style={{ gap: 8, padding: 8 }}>
      {layout.share ? (
        <>
          {layout.shares.length > 1 && (
            <ScrollView
              horizontal
              contentContainerStyle={{ gap: 8 }}
              accessibilityLabel="共享内容"
            >
              {layout.shares.map((share) => (
                <XGUIButton
                  key={share.key}
                  size="mini"
                  variant={
                    share.key === layout.share?.key ? "primary" : "secondary"
                  }
                  onPress={() =>
                    updateView({
                      selectedShare: share.key,
                      pinnedCamera: undefined,
                      peoplePage: 0,
                    })
                  }
                >
                  {nameFor(share)}的屏幕
                </XGUIButton>
              ))}
            </ScrollView>
          )}
          <View style={{ flexDirection: "row", gap: 8 }}>
            {layout.focus?.source === "camera" && (
              <XGUIButton
                size="mini"
                variant="secondary"
                onPress={() => updateView({ pinnedCamera: undefined })}
              >
                返回共享
              </XGUIButton>
            )}
            <XGUIButton
              size="mini"
              variant="secondary"
              onPress={() =>
                updateView({ peopleHidden: !current.peopleHidden })
              }
            >
              {current.peopleHidden ? "显示人物栏" : "隐藏人物栏"}
            </XGUIButton>
          </View>
          <View style={{ flexDirection: wide ? "row" : "column", gap: 8 }}>
            {layout.focus &&
              renderTile(layout.focus, {
                flex: wide ? 1 : undefined,
                width: wide ? undefined : "100%",
                aspectRatio: 16 / 9,
              })}
            {!current.peopleHidden && (
              <View
                accessibilityLabel="人物栏"
                style={{
                  flexDirection: wide ? "column" : "row",
                  width: wide ? 176 : undefined,
                  gap: 8,
                }}
              >
                {layout.thumbnails.map((tile) =>
                  renderTile(
                    tile,
                    { flex: wide ? undefined : 1, aspectRatio: 16 / 9 },
                    () =>
                      updateView({
                        pinnedCamera:
                          tile.source === "screen_share"
                            ? undefined
                            : {
                                shareKey: layout.share!.key,
                                identity: tile.participant.identity,
                              },
                      }),
                  ),
                )}
              </View>
            )}
          </View>
        </>
      ) : (
        <>
          <XGUIButton
            size="mini"
            variant="secondary"
            onPress={() =>
              updateView({ speakerView: !current.speakerView, page: 0 })
            }
          >
            {current.speakerView ? "宫格视图" : "发言人视图"}
          </XGUIButton>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {[...layout.grid]
              .sort(
                (a, b) =>
                  Number(b.participant.identity === mainCamera) -
                  Number(a.participant.identity === mainCamera),
              )
              .map((tile) =>
                renderTile(tile, {
                  width:
                    current.speakerView ||
                    tile.participant.identity === mainCamera
                      ? "100%"
                      : "31%",
                  aspectRatio: current.speakerView ? 16 / 9 : 1,
                }),
              )}
          </View>
        </>
      )}
      {layout.pages > 1 && !(layout.share && current.peopleHidden) && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <XGUIButton
            size="mini"
            variant="secondary"
            disabled={layout.page === 0}
            onPress={() =>
              updateView(
                layout.share
                  ? { peoplePage: layout.page - 1 }
                  : { page: layout.page - 1 },
              )
            }
          >
            上一页
          </XGUIButton>
          <Text>
            {layout.page + 1} / {layout.pages}
          </Text>
          <XGUIButton
            size="mini"
            variant="secondary"
            disabled={layout.page + 1 >= layout.pages}
            onPress={() =>
              updateView(
                layout.share
                  ? { peoplePage: layout.page + 1 }
                  : { page: layout.page + 1 },
              )
            }
          >
            下一页
          </XGUIButton>
        </View>
      )}
    </View>
  );
}

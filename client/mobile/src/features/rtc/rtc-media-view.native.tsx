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

function tilePublication(tile: RTCVideoTile<Participant>) {
  for (const publication of tile.participant.videoTrackPublications.values())
    if (
      publication.source === tile.source &&
      !publication.isMuted &&
      (!tile.trackSid || publication.trackSid === tile.trackSid)
    )
      return publication;
}

const gap = 8;
const wideThumbnail = 176;
const aspect = 16 / 9;

function NativeVideoTile({
  tile,
  name,
  style,
  onFocus,
  mini = false,
}: {
  tile: RTCVideoTile<Participant>;
  name: string;
  style?: StyleProp<ViewStyle>;
  onFocus?: () => void;
  mini?: boolean;
}) {
  const publication = tilePublication(tile);
  const label = tile.source === "screen_share" ? `${name}的屏幕` : name;
  return (
    <Pressable
      disabled={!onFocus}
      accessibilityRole={onFocus ? "button" : undefined}
      accessibilityLabel={onFocus ? `放大${label}` : label}
      onPress={onFocus}
      style={[
        {
          backgroundColor: "#202020",
          borderRadius: mini ? 0 : 8,
          overflow: "hidden",
        },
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
          objectFit={mini && tile.source === "camera" ? "cover" : "contain"}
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
      {!mini && (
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
      )}
    </Pressable>
  );
}

export function RTCMediaView({
  media,
  session,
  onSharingChange,
  visible = true,
  mini = false,
}: {
  media: MobileRTCMedia;
  session?: RTCSession;
  onSharingChange?: (sharing: boolean) => void;
  visible?: boolean;
  mini?: boolean;
}) {
  useSyncExternalStore(media.subscribe, media.getSnapshot);
  const { width } = useWindowDimensions();
  const [measuredWidth, setMeasuredWidth] = useState<number>();
  const contentWidth = measuredWidth ?? Math.max(1, width - gap * 2);
  const wide = contentWidth >= 760 - gap * 2;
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
  const options = {
    ...current,
    localIdentity: media.room?.localParticipant.identity,
    activeSpeaker: media.room?.activeSpeakers[0]?.identity,
    peopleLimit: wide ? 4 : 3,
  };
  const intended = rtcPresentationLayout(participants, options);
  const shareKey = intended.share?.key;
  const shareReady = !!(
    intended.share && tilePublication(intended.share)?.track
  );
  const [presentingRoom, setPresentingRoom] = useState<string>();
  useEffect(() => {
    if (!shareKey || shareReady)
      setPresentingRoom(shareKey ? session?.id : undefined);
  }, [session?.id, shareKey, shareReady]);
  const waitingForShare =
    !!shareKey && !shareReady && presentingRoom !== session?.id;
  const pendingShares = waitingForShare
    ? intended.targets.filter((target) => target.source === "screen_share")
    : [];
  const layout = waitingForShare
    ? rtcPresentationLayout(participants, {
        ...options,
        galleryOnly: true,
        reservedRemoteVideos: pendingShares.filter(
          (target) => target.identity !== options.localIdentity,
        ).length,
      })
    : intended;
  useEffect(() => {
    updateView({
      selectedShare: shareKey,
      ...(!shareKey
        ? { pinnedCamera: undefined, peoplePage: 0, peopleHidden: false }
        : {}),
    });
  }, [session?.id, shareKey]);
  useEffect(() => {
    onSharingChange?.(!!layout.share);
  }, [layout.share?.key, onSharingChange]);
  const mainTarget =
    layout.targets.find((target) => target.quality === 2) ?? layout.targets[0];
  const mainTile =
    layout.focus ??
    layout.grid.find(
      (tile) => tile.participant.identity === mainTarget?.identity,
    ) ??
    layout.grid[0];
  const targets = JSON.stringify([
    ...pendingShares,
    ...(mini ? (mainTarget ? [mainTarget] : []) : layout.targets),
  ]);
  const mainCamera = layout.targets.find(
    (target) => target.quality === 2,
  )?.identity;
  useEffect(() => {
    media.setVisibleVideos(visible ? JSON.parse(targets) : []);
  }, [targets, media, visible]);
  useEffect(() => () => media.setVisibleVideos([]), [media]);
  const memberNames = new Map(
    session?.members.map((m) => [participantID(m), m.name]),
  );
  const namesByIdentity = new Map(
    session?.connections.map((c) => [
      c.identity,
      memberNames.get(participantID(c)),
    ]),
  );
  const nameFor = (tile: RTCVideoTile<Participant>) =>
    namesByIdentity.get(tile.participant.identity) ||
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
      mini={mini}
      style={style}
      onFocus={onFocus}
    />
  );
  return (
    <View
      style={
        mini
          ? { width: "100%", aspectRatio: aspect, backgroundColor: "#202020" }
          : { gap: 8, padding: 8 }
      }
    >
      {!mini && intended.shares.length > 1 && (
        <ScrollView
          horizontal
          contentContainerStyle={{ gap: 8 }}
          accessibilityLabel="共享内容"
        >
          {intended.shares.map((share) => (
            <XGUIButton
              key={share.key}
              size="mini"
              variant={share.key === shareKey ? "primary" : "secondary"}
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
      {!mini &&
        (layout.share ? (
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
        ) : (
          <XGUIButton
            size="mini"
            variant="secondary"
            onPress={() =>
              updateView({ speakerView: !current.speakerView, page: 0 })
            }
          >
            {current.speakerView ? "宫格视图" : "发言人视图"}
          </XGUIButton>
        ))}
      {mini && !mainTile && (
        <Text style={{ color: "white", padding: 12 }}>等待视频画面…</Text>
      )}
      {waitingForShare && !mini && (
        <Text accessibilityLiveRegion="polite">正在加载共享画面…</Text>
      )}
      <View
        onLayout={(event) =>
          setMeasuredWidth(event.nativeEvent.layout.width || undefined)
        }
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          gap,
          ...(mini ? { flex: 1 } : {}),
          ...(wide && !mini && layout.thumbnails.length > 0
            ? {
                minHeight:
                  layout.thumbnails.length * (wideThumbnail / aspect + gap) -
                  gap,
              }
            : {}),
        }}
      >
        {/* A visible track keeps the same native surface as its size and position change. */}
        {(mini
          ? mainTile
            ? [mainTile]
            : []
          : layout.focus
            ? [layout.focus, ...layout.thumbnails]
            : [...layout.grid].sort(
                (a, b) =>
                  Number(b.participant.identity === mainCamera) -
                  Number(a.participant.identity === mainCamera),
              )
        ).map((tile, index) => {
          if (mini)
            return renderTile(tile, { width: "100%", aspectRatio: aspect });
          if (!layout.share)
            return renderTile(tile, {
              width:
                current.speakerView || tile.participant.identity === mainCamera
                  ? "100%"
                  : "31%",
              aspectRatio: current.speakerView ? aspect : 1,
            });
          if (tile === layout.focus)
            return renderTile(tile, {
              width:
                wide && layout.thumbnails.length
                  ? contentWidth - wideThumbnail - gap
                  : "100%",
              aspectRatio: aspect,
            });
          const people = layout.thumbnails.length;
          return renderTile(
            tile,
            wide
              ? {
                  position: "absolute",
                  top: (index - 1) * (wideThumbnail / aspect + gap),
                  right: 0,
                  width: wideThumbnail,
                  aspectRatio: aspect,
                }
              : {
                  width: Math.max(
                    1,
                    Math.floor((contentWidth - (people - 1) * gap) / people),
                  ),
                  aspectRatio: aspect,
                },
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
          );
        })}
      </View>
      {!mini && layout.pages > 1 && !(layout.share && current.peopleHidden) && (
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

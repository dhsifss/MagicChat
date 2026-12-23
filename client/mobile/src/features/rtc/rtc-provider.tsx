import { useIntegrations } from "@/providers/integration-provider";
import type { IntegrationClient } from "../../../../sdk/typescript/integrations";
import { createMeetingSession } from "@/infrastructure/rtc/meeting-session";
import { resolvePrivatePushRoute } from "@/notifications/push-private-server-api";
import * as Notifications from "expo-notifications";
import { parsePushNotificationData } from "@/notifications/push-types";
import { loadPushDelegation } from "@/notifications/push-registration-store";
import { attachRTCSystem } from "./rtc-system";
import { useLocalSearchParams } from "expo-router";
import { useRealtime } from "@/realtime/realtime-context";
import {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Alert, AppState, Keyboard, View } from "react-native";
import { Phone, PictureInPicture2 } from "lucide-react-native";
import { useAuth, useAuthenticatedSession } from "@/providers/auth-provider";
import { CompactIconButton } from "@/components/buttons/compact-icon-button";
import { XGUIButton, useXGUITheme } from "@/xgui";
import { XGUIOverlay } from "@/xgui/components/xgui-overlay-host";
import {
  RTCController,
  incomingRTCInvitations,
  type RTCTransport,
} from "@/domain/rtc/rtc";
import { MobileRTCMedia } from "./rtc-media";
import {
  createRTCDeviceID,
  getRTCRingDeviceID,
} from "@/infrastructure/rtc/device-id";
import { FloatingMeetingSurface } from "./floating-meeting-surface";
import { MeetingPage } from "./meeting-page";
import { participantMatches } from "@/domain/rtc/participant";
import type { AuthenticatedTarget } from "@/core/server-target";

const Context = createContext<{
  moduleEnabled: boolean;
  controller: RTCController;
  media: MobileRTCMedia;
  request: RTCTransport;
  origin: string;
  settings: boolean;
  scope: string;
  setSettings: (value: boolean) => void;
} | null>(null);
function createMeetingRuntime(
  session: AuthenticatedTarget,
  generation: number,
  sdk: Promise<IntegrationClient>,
) {
  const device = createRTCDeviceID();
  const media = new MobileRTCMedia();
  const transport = createMeetingSession(sdk, device, getRTCRingDeviceID);
  const request: RTCTransport = transport.request;
  const controller = new RTCController(transport.ready, media, session.userId);
  const module = {
    subscribe: controller.subscribe,
    getSnapshot: controller.getModuleSnapshot,
  };
  return {
    scope: JSON.stringify([
      session.id,
      session.url,
      session.userId,
      generation,
    ]),
    module,
    request,
    transport,
    media,
    controller,
  };
}

export function MobileRTCProvider({ children }: { children: ReactNode }) {
  const sdk = useIntegrations();
  if (!sdk) return <>{children}</>;
  return <ReadyMobileRTCProvider sdk={sdk}>{children}</ReadyMobileRTCProvider>;
}
function CallBackground({
  hidden,
  children,
}: {
  hidden: boolean;
  children: ReactNode;
}) {
  return (
    <View
      style={{ flex: 1 }}
      accessibilityElementsHidden={hidden}
      importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
    >
      {children}
    </View>
  );
}

function ReadyMobileRTCProvider({
  sdk,
  children,
}: {
  sdk: Promise<IntegrationClient>;
  children: ReactNode;
}) {
  const { subscribeRTC } = useRealtime();
  const session = useAuthenticatedSession();
  const { generation } = useAuth();
  const [settingsRuntime, setSettingsRuntime] = useState<ReturnType<
    typeof createMeetingRuntime
  > | null>(null);
  const runtime = useMemo(
    () => createMeetingRuntime(session, generation, sdk),
    [session, generation, sdk],
  );
  const settings = settingsRuntime === runtime;
  const [overlayVisible, setOverlayVisible] = useState(false);
  const onOverlayVisibility = useCallback(
    (visible: boolean) => setOverlayVisible(visible),
    [],
  );
  const setSettings = (value: boolean) =>
    setSettingsRuntime(value ? runtime : null);
  const configuration = useSyncExternalStore(
    runtime.module.subscribe,
    runtime.module.getSnapshot,
  );
  useEffect(() => {
    let mounted = true;
    const subscription = Notifications.addNotificationReceivedListener(
      (notification) => {
        const payload = parsePushNotificationData(
          notification.request.content.data,
        );
        if (!payload || !payload.event.startsWith("rtc.")) return;
        void loadPushDelegation()
          .then((delegation) => {
            if (
              mounted &&
              delegation?.grantId === payload.grantId &&
              delegation.target.id === session.id &&
              delegation.target.url === session.url &&
              delegation.target.userId === session.userId
            )
              void runtime.controller.refresh();
          })
          .catch(() => undefined);
      },
    );
    return () => {
      mounted = false;
      subscription.remove();
    };
  }, [runtime, session]);
  useEffect(
    () =>
      subscribeRTC?.(() => {
        void sdk.then((client) => client.meetings.invalidate()).catch(() => {});
      }),
    [sdk, subscribeRTC],
  );
  useEffect(
    () =>
      attachRTCSystem(
        runtime.controller,
        JSON.stringify([session.id, session.url, session.userId, generation]),
        async (event) => {
          const delegation = await loadPushDelegation();
          if (
            !delegation ||
            delegation.grantId !== event.grantId ||
            delegation.status !== "registered" ||
            delegation.target.id !== session.id ||
            delegation.target.url !== session.url ||
            delegation.target.userId !== session.userId
          )
            return null;
          const route = await resolvePrivatePushRoute(
            session,
            event.routeToken!,
            { sdk },
          ).catch((error) => {
            if (
              error &&
              typeof error === "object" &&
              "status" in error &&
              [401, 403, 404, 410].includes(Number(error.status))
            )
              return null;
            throw error;
          });
          if (!route?.rtcSessionId || route.rtcInvitationId !== event.callUUID)
            return null;
          await runtime.controller.refresh();
          return route.rtcSessionId;
        },
      ),
    [runtime, session, generation],
  );
  useEffect(() => {
    runtime.controller.setForeground(AppState.currentState === "active", true);
    void runtime.controller.start().catch(() => undefined);
    const subscription = AppState.addEventListener("change", (state) =>
      runtime.controller.setForeground(state === "active", true),
    );
    return () => {
      subscription.remove();
      runtime.controller.stop();
      runtime.transport.dispose();
    };
  }, [runtime]);
  return (
    <Context.Provider
      value={{
        ...runtime,
        origin: runtime.transport.origin || configuration.url,
        settings,
        setSettings,
        scope: runtime.scope,
        moduleEnabled: configuration.enabled,
      }}
    >
      <CallBackground hidden={overlayVisible}>{children}</CallBackground>
      <CallHost onVisibilityChange={onOverlayVisibility} />
    </Context.Provider>
  );
}
export function useRTCConversationActions(
  conversation: { id: string; type: string } | undefined,
) {
  const runtime = useContext(Context);
  const state = useSyncExternalStore(
    runtime?.controller.subscribe ?? emptySubscribe,
    runtime?.controller.getSnapshot ?? emptySnapshot,
  );
  return useMemo(() => {
    if (
      !runtime ||
      !runtime.moduleEnabled ||
      !state?.enabled ||
      !conversation ||
      conversation.type !== "direct"
    )
      return [];
    const meeting = state.sessions.find(
      (s) =>
        (s.conversation_id === conversation.id ||
          s.conversation_ids?.includes(conversation.id)) &&
        s.status !== "ended" &&
        s.kind === "meeting",
    );
    if (!meeting && !state.creationEnabled) return [];
    const audio = {
      icon: Phone,
      label: meeting ? "加入会议" : "语音通话",
      onPress: () => {
        if (meeting) runtime.controller.select(meeting);
        else void runtime.controller.begin(conversation.id, "audio");
      },
    };
    return [audio];
  }, [conversation, runtime, state]);
}
const emptySubscribe = () => () => {};
const emptySnapshot = () => null;
function CallHost({
  onVisibilityChange,
}: { onVisibilityChange?: (visible: boolean) => void } = {}) {
  const runtime = useContext(Context)!;
  const { controller, media } = runtime;
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
  );
  const { colors } = useXGUITheme();
  const invitation = incomingRTCInvitations(
    state.sessions,
    controller.serverNow(),
    state.incomingIds,
  )[0];
  const owns =
    state.mediaActive ||
    state.recovering ||
    (!!state.selected && controller.isJoining(state.selected.id)) ||
    (!!state.selected?.connection &&
      state.selected.status !== "ended" &&
      state.selected.connection.connection_phase !== "left");
  const session = !owns && invitation ? invitation : state.selected;
  const invitationKey = invitation
    ? JSON.stringify([
        runtime.scope,
        invitation.id,
        invitation.invitations
          .filter(
            (i) =>
              i.status === "pending" &&
              participantMatches(i, controller.userId),
          )
          .map((i) => i.id)
          .sort(),
      ])
    : null;
  const [dismissedInvitation, setDismissedInvitation] = useState<string | null>(
    null,
  );
  useEffect(() => {
    if (state.error && !session) {
      Alert.alert("通话操作失败", state.error);
      controller.clearError();
    }
  }, [controller, state.error, session]);
  const hidden = !!(
    state.minimized &&
    !runtime.settings &&
    (owns || !invitation || dismissedInvitation === invitationKey)
  );
  const floating =
    hidden &&
    owns &&
    session?.media_mode === "video" &&
    session.status !== "ended";
  const available = !!(
    runtime.origin &&
    state.enabled &&
    (runtime.moduleEnabled || owns) &&
    (session || runtime.settings)
  );
  const visible = available && !hidden;
  useLayoutEffect(() => {
    if (visible) Keyboard.dismiss();
  }, [visible]);
  useLayoutEffect(() => {
    onVisibilityChange?.(visible);
    return () => onVisibilityChange?.(false);
  }, [visible, onVisibilityChange]);
  if (!available) return null;
  const dismiss = () => {
    if (runtime.settings) runtime.setSettings(false);
    else if (owns || invitation) {
      if (!owns && invitation) setDismissedInvitation(invitationKey);
      controller.minimize();
    } else controller.close();
  };
  return (
    <XGUIOverlay
      priority={1_000_000}
      modal={visible}
      onRequestClose={visible ? dismiss : undefined}
    >
      <View
        accessibilityViewIsModal={visible}
        pointerEvents="box-none"
        style={{ position: "absolute", inset: 0, zIndex: 1000 }}
      >
        <FloatingMeetingSurface
          mini={!!floating}
          dock={hidden && !floating}
          textColor={colors.textPrimary}
          hidden={hidden && !floating}
          backgroundColor={colors.background0}
          onRestore={controller.restore}
          onAccessibilityEscape={dismiss}
        >
          {!floating &&
            owns &&
            session?.media_mode === "video" &&
            !runtime.settings && (
              <View
                style={{
                  position: "absolute",
                  top: 8,
                  right: 8,
                  zIndex: 1,
                  padding: 2,
                  borderRadius: 8,
                  backgroundColor: colors.background0,
                }}
              >
                <CompactIconButton
                  icon={PictureInPicture2}
                  accessibilityLabel="画中画"
                  buttonSize={36}
                  iconColor={colors.textPrimary}
                  onPress={dismiss}
                />
              </View>
            )}
          {!floating &&
            (!owns || session?.media_mode !== "video" || runtime.settings) && (
              <View
                style={{
                  flexDirection: "row",
                  justifyContent: "flex-end",
                  padding: 8,
                }}
              >
                <XGUIButton size="mini" variant="secondary" onPress={dismiss}>
                  {owns && !runtime.settings ? "最小化" : "关闭"}
                </XGUIButton>
              </View>
            )}
          <MeetingPage
            key={runtime.scope + ":" + runtime.origin + ":" + runtime.settings}
            origin={runtime.origin}
            controller={controller}
            media={media}
            request={runtime.request}
            session={session ?? undefined}
            settings={runtime.settings}
            visible={!hidden || !!floating}
            mini={!!floating}
          />
        </FloatingMeetingSurface>
      </View>
    </XGUIOverlay>
  );
}
export function RTCConversationButtons({
  conversation,
}: {
  conversation: { id: string; type: string };
}) {
  const actions = useRTCConversationActions(conversation);
  if (!actions.length) return null;
  return (
    <View style={{ flexDirection: "row" }}>
      <MobileRTCSettings />
      {actions.map((a) => (
        <CompactIconButton
          key={a.label}
          icon={a.icon}
          accessibilityLabel={a.label}
          onPress={a.onPress}
        />
      ))}
    </View>
  );
}

export function useRTCRecordAction(sessionId: string) {
  const runtime = useContext(Context);
  const state = useSyncExternalStore(
    runtime?.controller.subscribe ?? emptySubscribe,
    runtime?.controller.getSnapshot ?? emptySnapshot,
  );
  return runtime?.moduleEnabled && state?.enabled
    ? () => {
        void runtime.controller.openRecord(sessionId);
      }
    : undefined;
}
export function RTCRecordButton({ sessionId }: { sessionId: string }) {
  const runtime = useContext(Context);
  const state = useSyncExternalStore(
    runtime?.controller.subscribe ?? emptySubscribe,
    runtime?.controller.getSnapshot ?? emptySnapshot,
  );
  return runtime?.moduleEnabled && state?.enabled ? (
    <XGUIButton
      variant="secondary"
      size="mini"
      onPress={() => void runtime.controller.openRecord(sessionId)}
    >
      查看通话
    </XGUIButton>
  ) : null;
}

export function RTCNotificationRoute() {
  const runtime = useContext(Context);
  const controller = runtime?.controller;
  const moduleEnabled = runtime?.moduleEnabled;
  const params = useLocalSearchParams<{ rtcSessionId?: string }>();
  const id = typeof params.rtcSessionId === "string" ? params.rtcSessionId : "";
  useEffect(() => {
    if (moduleEnabled && controller && /^[a-f0-9-]{36}$/i.test(id))
      void controller.openRecord(id);
  }, [controller, moduleEnabled, id]);
  return null;
}
export function MobileRTCSettings() {
  const runtime = useContext(Context);
  const state = useSyncExternalStore(
    runtime?.controller.subscribe ?? emptySubscribe,
    runtime?.controller.getSnapshot ?? emptySnapshot,
  );
  if (!runtime?.moduleEnabled || !state?.enabled) return null;
  return (
    <XGUIButton
      size="mini"
      variant="secondary"
      onPress={() => runtime.setSettings(true)}
    >
      来电设置
    </XGUIButton>
  );
}
